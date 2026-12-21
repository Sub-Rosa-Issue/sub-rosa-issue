import { normalizeError, publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger, type Logger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.keeper.src.status");
import type { SubRosaClient } from "@sub-rosa/sdk";
import { fetchRoundSignature, type DrandClient } from "@sub-rosa/tlock";
import {
  resolveTimeContext,
  systemClock,
  systemTime,
  type Clock,
  type PartialTimeContext,
} from "@sub-rosa/time";

import type { KeeperCheckpointFile } from "./checkpoint.js";
import { decideKeeperDryRunAction, type KeeperDryRunPhase } from "./dry-run.js";
import { VOID_GRACE_SECONDS, type GuardSkipRecord } from "./settlement-guard.js";
import { compareRoundIds, type WatchedRound } from "./store.js";

export type RoundStatus =
  | "Unknown"
  | "Open"
  | "Revealing"
  | "Cleared"
  | "Settled"
  | "Voided"
  | "NotFound";

export type SettlementIndicator = "pending" | "submitted" | "terminal" | "none";

/** One-line rendering of a guard refusal, e.g. `settle refused: refund_missing`. */
export function guardSkipIndicator(skip: GuardSkipRecord | null): string | null {
  if (!skip) return null;
  return `${skip.action} refused: ${skip.reason}`;
}

export interface RoundStatusView {
  roundId: string;
  status: RoundStatus;
  phase: KeeperDryRunPhase;
  cursor: number | string | null;
  lastHash: string | null;
  nextAction: string;
  commitDeadline: number | null;
  revealDeadline: number | null;
  revealRound: number | null;
  revealReady: boolean;
  commitClosed: boolean;
  revealWindowOpen: boolean;
  voidableAfter: number | null;
  bidderCount: number | null;
  revealedCount: number | null;
  winner: string | null;
  winningValue: string | null;
  clearingRule: "HighestBid" | "LowestBid" | null;
  settlement: SettlementIndicator;
  /**
   * The last contract rule the settlement guard refused, if any: a round held
   * back because submitting it would have been rejected on-chain.
   */
  guardSkip: GuardSkipRecord | null;
  /** {@link guardSkipIndicator} for `guardSkip` — compact, log-friendly. */
  guardSkipIndicator: string | null;
  lastKeeperAction: string | null;
  lastError: string | null;
  retryCount: number;
  updatedAt: string;
}

export interface KeeperServiceHealth {
  rpc: "ok" | "degraded" | "down";
  drand: "ok" | "degraded" | "down";
  reason?: string;
  checkedAt: string;
}

export interface KeeperStatusResponse {
  contractId: string;
  network: string;
  uptimeSeconds: number;
  rounds: RoundStatusView[];
  health: KeeperServiceHealth;
  now: string;
}

export const ROUND_PROGRESS_REVIEW_AFTER_MS = 60 * 60 * 1000;
export const ROUND_PROGRESS_REVIEW_RETRY_THRESHOLD = 3;

export type RoundProgressClassification =
  | "waiting"
  | "overdue for review"
  | "terminal"
  | "insufficient evidence";

export interface KeeperRoundProgressView {
  roundId: string;
  phase: string | null;
  checkpointAt: string | null;
  elapsedMs: number | null;
  retryCount: number;
  classification: RoundProgressClassification;
}

export interface BuildRoundProgressViewArgs {
  round: WatchedRound;
  checkpointAt?: string | null;
}

const KEEPER_PROGRESS_PHASES: ReadonlySet<KeeperDryRunPhase> = new Set([
  "awaiting-drand",
  "stale-open",
  "revealing",
  "awaiting-clear",
  "ready-to-clear",
  "ready-to-settle",
  "complete",
]);
const KEEPER_PROGRESS_STATUSES = new Set([
  "Open",
  "Revealing",
  "Cleared",
  "Settled",
  "Voided",
]);

function deriveRoundProgressView(
  args: BuildRoundProgressViewArgs,
  nowMs: number,
): KeeperRoundProgressView {
  const { round } = args;
  const checkpointAt = args.checkpointAt ?? null;
  const phase =
    (round.phase && KEEPER_PROGRESS_PHASES.has(round.phase)
      ? round.phase
      : null) ??
    (KEEPER_PROGRESS_STATUSES.has(round.lastStatus) ? round.lastStatus : null);
  const checkpointMs =
    typeof checkpointAt === "string" ? Date.parse(checkpointAt) : Number.NaN;
  const hasCheckpointTime =
    Number.isFinite(checkpointMs) && checkpointMs > 0 && checkpointMs <= nowMs;
  const elapsedMs = hasCheckpointTime ? nowMs - checkpointMs : null;

  let classification: RoundProgressClassification;
  if (round.lastStatus === "Settled" || round.lastStatus === "Voided") {
    classification = "terminal";
  } else if (
    !phase ||
    !hasCheckpointTime ||
    !Number.isSafeInteger(round.retryCount) ||
    round.retryCount < 0
  ) {
    classification = "insufficient evidence";
  } else if (
    (elapsedMs !== null && elapsedMs >= ROUND_PROGRESS_REVIEW_AFTER_MS) ||
    round.retryCount >= ROUND_PROGRESS_REVIEW_RETRY_THRESHOLD
  ) {
    classification = "overdue for review";
  } else {
    classification = "waiting";
  }

  return {
    roundId: round.roundId,
    phase,
    checkpointAt,
    elapsedMs,
    retryCount: round.retryCount,
    classification,
  };
}

/** Build a read-only progress view for one stored round and checkpoint time. */
export function buildRoundProgressView(
  args: BuildRoundProgressViewArgs,
  clock: Clock = systemClock,
): KeeperRoundProgressView {
  return deriveRoundProgressView(args, clock.nowMs());
}

/** Build a single-clock progress snapshot, with the longest-idle round first. */
export function buildKeeperProgressReport(
  rounds: readonly WatchedRound[],
  checkpoint: KeeperCheckpointFile | undefined,
  clock: Clock = systemClock,
): KeeperRoundProgressView[] {
  const nowMs = clock.nowMs();
  return rounds
    .map((round) =>
      deriveRoundProgressView(
        {
          round,
          checkpointAt: checkpoint?.rounds[round.roundId]?.updatedAt,
        },
        nowMs,
      ),
    )
    .sort((a, b) => {
      if (a.elapsedMs === null) {
        return b.elapsedMs === null ? compareRoundIds(a.roundId, b.roundId) : 1;
      }
      if (b.elapsedMs === null) return -1;
      return b.elapsedMs - a.elapsedMs || compareRoundIds(a.roundId, b.roundId);
    });
}

export type StatusReader = Pick<SubRosaClient, "getRound" | "getBidState">;

export interface BuildRoundStatusArgs {
  reader: StatusReader;
  drand: DrandClient;
  roundId: bigint;
  nowSeconds?: number;
  clock?: Clock;
  settlement?: SettlementIndicator;
  watched?: WatchedRound;
  guardSkip?: GuardSkipRecord | null;
}

export interface BuildStatusSource {
  logger?: Logger;
  reader: StatusReader;
  drand: DrandClient;
  storeRounds: () => WatchedRound[];
  contractId: string;
  network: string;
  epochMs?: number;
  nowSeconds?: number;
  settleIndicator?: (roundId: bigint) => SettlementIndicator;
  /** Typed reason the settlement guard last refused, for each round. */
  guardSkip?: (roundId: bigint) => GuardSkipRecord | null;
  /** Injectable wall clock. Default: systemClock. */
  time?: PartialTimeContext;
}

async function countRevealed(
  reader: StatusReader,
  roundId: bigint,
  bidders: string[],
): Promise<number | null> {
  try {
    const states = await Promise.all(
      bidders.map((b) => reader.getBidState(roundId, b)),
    );
    return states.filter((s) => s.revealed_value != null).length;
  } catch {
    return null;
  }
}

export async function buildRoundStatus(
  args: BuildRoundStatusArgs,
): Promise<RoundStatusView> {
  const { reader, drand, roundId, watched, settlement = "none" } = args;
  const clock = args.clock ?? systemClock;
  const nowSeconds = args.nowSeconds ?? clock.nowSeconds();
  const ridStr = roundId.toString();
  const guardSkip = args.guardSkip ?? null;

  let round;
  try {
    round = await reader.getRound(roundId);
  } catch (e) {
    const msg = normalizeError(e).message;
    const notFound = /RoundNotFound/i.test(msg);
    return {
      roundId: ridStr,
      status: notFound ? "NotFound" : "Unknown",
      phase: watched?.phase ?? (notFound ? "complete" : "awaiting-drand"),
      cursor: watched?.cursor ?? null,
      lastHash: watched?.lastHash ?? null,
      nextAction: notFound ? "round does not exist" : "awaiting first keeper tick",
      commitDeadline: null,
      revealDeadline: null,
      revealRound: null,
      revealReady: false,
      commitClosed: false,
      revealWindowOpen: false,
      voidableAfter: null,
      bidderCount: null,
      revealedCount: null,
      winner: null,
      winningValue: null,
      clearingRule: null,
      settlement,
      guardSkip,
      guardSkipIndicator: guardSkipIndicator(guardSkip),
      lastKeeperAction: watched?.lastAction ?? null,
      lastError: watched?.lastError ? publicErrorMessage(watched.lastError) : null,
      retryCount: watched?.retryCount ?? 0,
      updatedAt: clock.toISOString(),
    };
  }

  const status = round.status.tag;
  const commitDeadline = Number(round.commit_deadline);
  const revealDeadline = Number(round.reveal_deadline);
  const revealRound = Number(round.reveal_round);
  const bidders = round.bidders ?? [];
  const revealedCount = await countRevealed(reader, roundId, bidders);

  const info = await drand.chain().info();
  const publishAtS = info.genesis_time + info.period * revealRound;

  const commitClosed = nowSeconds > commitDeadline;
  const revealWindowOpen =
    status === "Revealing" && nowSeconds <= revealDeadline;
  const voidableAfter = revealDeadline + VOID_GRACE_SECONDS;

  const phase = decideKeeperDryRunAction(
    { status: round.status, reveal_deadline: round.reveal_deadline },
    bidders.length,
    revealedCount,
    nowSeconds,
  );

  // R is the publisher clock: the keeper's signature-building step can only
  // happen once the Drand chain has reached R. We treat `now >= publishAtS`
  // as signal that R's signature is fetchable; an API replica may briefly lag.
  const revealReady = status === "Open" && nowSeconds >= publishAtS;

  let settlementIndicator = settlement;
  if (status === "Settled" || status === "Voided") {
    settlementIndicator = "terminal";
  }

  return {
    roundId: ridStr,
    status,
    phase: watched?.phase ?? phase.currentPhase,
    cursor: watched?.cursor ?? null,
    lastHash: watched?.lastHash ?? null,
    nextAction: phase.nextAction,
    commitDeadline,
    revealDeadline,
    revealRound,
    revealReady,
    commitClosed,
    revealWindowOpen,
    voidableAfter,
    bidderCount: bidders.length,
    revealedCount,
    winner: round.winner ?? null,
    winningValue: round.winning_bid == null ? null : round.winning_bid.toString(),
    clearingRule: round.clearing_rule?.tag ?? null,
    settlement: settlementIndicator,
    guardSkip,
    guardSkipIndicator: guardSkipIndicator(guardSkip),
    lastKeeperAction: watched?.lastAction ?? null,
    lastError: watched?.lastError ? publicErrorMessage(watched.lastError) : null,
    retryCount: watched?.retryCount ?? 0,
    updatedAt: clock.toISOString(),
  };
}

async function signatureAvailable(
  drand: DrandClient,
  revealRound: number,
): Promise<boolean> {
  try {
    await fetchRoundSignature(drand, revealRound);
    return true;
  } catch {
    return false;
  }
}

export async function buildKeeperStatus(source: BuildStatusSource): Promise<KeeperStatusResponse> {
  const {
    reader,
    drand,
    storeRounds,
    contractId,
    network,
    settleIndicator,
    guardSkip,
    epochMs,
    nowSeconds,
  } = source;

  const { clock } = resolveTimeContext(systemTime, source.time);
  const health = await checkHealth(reader, drand, clock, source.logger);
  const nowMs = clock.nowMs();
  const startedAt = epochMs ?? nowMs;
  const watched = storeRounds();

  const rounds = await Promise.all(
    watched.map((w) =>
      buildRoundStatus({
        reader,
        drand,
        roundId: BigInt(w.roundId),
        watched: w,
        nowSeconds,
        clock,
        settlement: settleIndicator?.(BigInt(w.roundId)) ?? "none",
        guardSkip: guardSkip?.(BigInt(w.roundId)) ?? null,
      }),
    ),
  );

  // Rounds that fail on-chain are still surfaced — we include any round whose
  // status is NotFound/Unknown so dashboards can see them rather than being
  // silently dropped. We just sort: active rounds first, then terminal.
  const statusOrder: Record<RoundStatus, number> = {
    Unknown: 0,
    Open: 1,
    Revealing: 2,
    Cleared: 3,
    Settled: 4,
    Voided: 5,
    NotFound: 6,
  };
  rounds.sort((a, b) => {
    const ao = statusOrder[a.status];
    const bo = statusOrder[b.status];
    if (ao !== bo) return ao - bo;
    return BigInt(a.roundId) < BigInt(b.roundId) ? -1 : 1;
  });

  return {
    contractId,
    network,
    uptimeSeconds: Math.max(0, Math.floor((nowMs - startedAt) / 1000)),
    rounds,
    health,
    now: clock.toISOString(),
  };
}

export async function checkHealth(
  reader: StatusReader,
  drand: DrandClient,
  clock: Clock = systemClock,
  logger: Logger = diagnostics,
): Promise<KeeperServiceHealth> {
  let rpc: "ok" | "degraded" | "down" = "ok";
  let drandStatus: "ok" | "degraded" | "down" = "ok";
  const reasons: string[] = [];

  try {
    await reader.getRound(0n);
  } catch (e) {
    // A valid health probe can legitimately return RoundNotFound; that still
    // proves the RPC endpoint is reachable and returning well-formed errors.
    const msg = normalizeError(e).message;
    if (/RoundNotFound|NotInitialized/i.test(msg)) {
      // healthy-enough: reachable
    } else {
      rpc = "down";
      logger.error("keeper-health-rpc-probe-failed", "[keeper-health] rpc probe failed:", { error: normalizeError(e) });
      reasons.push("rpc: unavailable");
    }
  }

  try {
    await drand.chain().info();
  } catch (e) {
    drandStatus = "down";
    const msg = normalizeError(e).message;
    logger.error("keeper-health-drand-probe-failed", "[keeper-health] drand probe failed:", { error: normalizeError(e) });
    reasons.push("drand: unavailable");
  }

  const worst = rpc === "down" || drandStatus === "down" ? "down" : "ok";
  return {
    rpc,
    drand: drandStatus,
    ...(reasons.length ? { reason: reasons.join("; ") } : {}),
    checkedAt: clock.toISOString(),
  };
}
