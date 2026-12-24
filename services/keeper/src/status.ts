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

import { decideKeeperDryRunAction, type KeeperDryRunPhase } from "./dry-run.js";
import {
  UNKNOWN_CHECKPOINT_TIMESTAMP,
  type KeeperCheckpointFile,
} from "./checkpoint.js";
import { VOID_GRACE_SECONDS, type GuardSkipRecord } from "./settlement-guard.js";
import type { WatchedRound } from "./store.js";

/** Active rounds are flagged for review after these quiet periods. */
export const KEEPER_PROGRESS_REVIEW_AFTER_SECONDS = {
  default: 15 * 60,
  "awaiting-drand": 30 * 60,
  "awaiting-clear": 30 * 60,
} as const;
export const KEEPER_PROGRESS_RETRY_REVIEW_THRESHOLD = 3;

export type KeeperProgressClassification =
  | "waiting"
  | "overdue for review"
  | "terminal"
  | "insufficient evidence";

export interface KeeperProgressView {
  classification: KeeperProgressClassification;
  phase: KeeperDryRunPhase | null;
  checkpointAt: string | null;
  elapsedSeconds: number | null;
  retryCount: number;
  reviewAfterSeconds: number | null;
}

export interface KeeperProgressReportEntry extends KeeperProgressView {
  roundId: string;
  status: string;
}

function isTerminalStatus(status: string): boolean {
  return status === "Settled" || status === "Voided";
}

function isActiveStatus(status: string): boolean {
  return status === "Open" || status === "Revealing" || status === "Cleared";
}

function phaseFromStatus(round: WatchedRound): KeeperDryRunPhase | null {
  if (round.phase) return round.phase;
  switch (round.lastStatus) {
    case "Open":
      return "awaiting-drand";
    case "Revealing":
      return "revealing";
    case "Cleared":
      return "ready-to-settle";
    case "Settled":
    case "Voided":
      return "complete";
    default:
      return null;
  }
}

/** Derive elapsed-progress status without mutating watched or checkpoint state. */
export function deriveKeeperProgressView(input: {
  status: string;
  phase: KeeperDryRunPhase | null;
  checkpointAt: string | null;
  retryCount: number;
  nowMs: number;
}): KeeperProgressView {
  const { status, phase, checkpointAt, retryCount, nowMs } = input;
  const timestampMs =
    checkpointAt === null || checkpointAt === UNKNOWN_CHECKPOINT_TIMESTAMP
      ? Number.NaN
      : Date.parse(checkpointAt);
  const hasValidTimestamp =
    Number.isFinite(timestampMs) && timestampMs <= nowMs;
  const elapsedSeconds = hasValidTimestamp
    ? Math.floor((nowMs - timestampMs) / 1000)
    : null;

  if (isTerminalStatus(status) || phase === "complete") {
    return {
      classification: "terminal",
      phase,
      checkpointAt,
      elapsedSeconds,
      retryCount,
      reviewAfterSeconds: null,
    };
  }

  if (!isActiveStatus(status) || phase === null || elapsedSeconds === null) {
    return {
      classification: "insufficient evidence",
      phase,
      checkpointAt,
      elapsedSeconds: null,
      retryCount,
      reviewAfterSeconds: null,
    };
  }

  const reviewAfterSeconds =
    phase === "awaiting-drand" || phase === "awaiting-clear"
      ? KEEPER_PROGRESS_REVIEW_AFTER_SECONDS[phase]
      : KEEPER_PROGRESS_REVIEW_AFTER_SECONDS.default;
  const classification =
    retryCount >= KEEPER_PROGRESS_RETRY_REVIEW_THRESHOLD ||
    elapsedSeconds >= reviewAfterSeconds
      ? "overdue for review"
      : "waiting";

  return {
    classification,
    phase,
    checkpointAt,
    elapsedSeconds,
    retryCount,
    reviewAfterSeconds,
  };
}

/**
 * Read-only progress report ordered from the longest elapsed duration to the
 * shortest. Missing timestamps sort after measured durations.
 */
export function buildKeeperProgressReport(
  rounds: readonly WatchedRound[],
  checkpoints: Pick<KeeperCheckpointFile, "rounds"> | undefined,
  clock: Clock = systemClock,
): KeeperProgressReportEntry[] {
  const nowMs = clock.nowMs();
  return rounds
    .map((round) => {
      const checkpoint = checkpoints?.rounds[round.roundId];
      return {
        roundId: round.roundId,
        status: round.lastStatus,
        ...deriveKeeperProgressView({
          status: round.lastStatus,
          phase: phaseFromStatus(round),
          checkpointAt:
            checkpoint?.updatedAt === UNKNOWN_CHECKPOINT_TIMESTAMP
              ? null
              : checkpoint?.updatedAt ?? null,
          retryCount: round.retryCount,
          nowMs,
        }),
      };
    })
    .sort((a, b) => {
      if (a.elapsedSeconds === null) return b.elapsedSeconds === null ? 0 : 1;
      if (b.elapsedSeconds === null) return -1;
      return b.elapsedSeconds - a.elapsedSeconds;
    });
}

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
