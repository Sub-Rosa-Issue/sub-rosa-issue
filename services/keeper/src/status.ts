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

// ---------------------------------------------------------------------------
// Deadline forecast
// ---------------------------------------------------------------------------

export type DeadlineKind = "commit" | "reveal" | "void";

export type DeadlineUrgency = "overdue" | "imminent" | "soon" | "upcoming";

export type DeadlineGroupKey = DeadlineUrgency | "unavailable";

/** Default look-ahead window for the read-only deadline forecast. */
export const DEFAULT_DEADLINE_LOOKAHEAD_SECONDS = 24 * 60 * 60;

/** A deadline this close is grouped as `imminent`. */
export const DEADLINE_IMMINENT_SECONDS = 15 * 60;

/** A deadline this close is grouped as `soon`. */
export const DEADLINE_SOON_SECONDS = 60 * 60;

const DEADLINE_KINDS: readonly DeadlineKind[] = ["commit", "reveal", "void"];

const DEADLINE_KIND_ORDER: Record<DeadlineKind, number> = {
  commit: 0,
  reveal: 1,
  void: 2,
};

export interface DeadlineEntry {
  roundId: string;
  kind: DeadlineKind;
  /** Unix seconds, or null when the status snapshot has no deadline. */
  deadline: number | null;
  status: RoundStatus;
}

export interface DeadlineForecastGroups {
  overdue: DeadlineEntry[];
  imminent: DeadlineEntry[];
  soon: DeadlineEntry[];
  upcoming: DeadlineEntry[];
  /** Deadlines the status snapshot could not provide. */
  unavailable: DeadlineEntry[];
}

export interface DeadlineForecast {
  /** Unix seconds the forecast was evaluated at. */
  now: number;
  lookaheadSeconds: number;
  /** Last unix second included by the look-ahead window. */
  horizon: number;
  groups: DeadlineForecastGroups;
  counts: Record<DeadlineGroupKey, number>;
  excluded: {
    /** Settled and Voided rounds, which never schedule more deadlines. */
    terminal: number;
    /** Deadlines later than the look-ahead window. */
    beyondHorizon: number;
  };
}

export interface DeadlineForecastOptions {
  lookaheadSeconds?: number;
  /** Override the snapshot's `now`; used by deterministic tests. */
  nowSeconds?: number;
}

/** Exact round-id comparison: numeric, not lexicographic (`9` before `10`). */
export function compareRoundIdsExact(a: string, b: string): number {
  try {
    const left = BigInt(a);
    const right = BigInt(b);
    return left < right ? -1 : left > right ? 1 : 0;
  } catch {
    return a < b ? -1 : a > b ? 1 : 0;
  }
}

function deadlineFor(round: RoundStatusView, kind: DeadlineKind): number | null {
  switch (kind) {
    case "commit":
      return round.commitDeadline;
    case "reveal":
      return round.revealDeadline;
    case "void":
      return round.voidableAfter;
  }
}

/** Phases that are already complete leave nothing to forecast. */
function isDeadlineApplicable(status: RoundStatus, kind: DeadlineKind): boolean {
  if (kind === "commit") return status === "Open" || status === "Unknown";
  if (kind === "reveal") return status !== "Cleared";
  return true;
}

function classifyUrgency(deadline: number, now: number): DeadlineUrgency {
  if (deadline < now) return "overdue";
  if (deadline <= now + DEADLINE_IMMINENT_SECONDS) return "imminent";
  if (deadline <= now + DEADLINE_SOON_SECONDS) return "soon";
  return "upcoming";
}

function compareDeadlineEntries(a: DeadlineEntry, b: DeadlineEntry): number {
  if (a.deadline !== null && b.deadline !== null && a.deadline !== b.deadline) {
    return a.deadline - b.deadline;
  }
  const byRound = compareRoundIdsExact(a.roundId, b.roundId);
  if (byRound !== 0) return byRound;
  return DEADLINE_KIND_ORDER[a.kind] - DEADLINE_KIND_ORDER[b.kind];
}

function emptyGroups(): DeadlineForecastGroups {
  return { overdue: [], imminent: [], soon: [], upcoming: [], unavailable: [] };
}

/**
 * Build a read-only forecast of upcoming commit, reveal and void deadlines
 * from an existing keeper status snapshot.
 *
 * Terminal rounds (Settled/Voided) are excluded, and so are deadlines of phases
 * a round has already completed. Deadlines the snapshot does
 * not provide go into `unavailable` rather than being guessed. Deadlines are
 * included up to and including `now + lookaheadSeconds`; equal deadlines are
 * ordered by exact round id and then commit → reveal → void.
 */
export function buildDeadlineForecast(
  status: KeeperStatusResponse,
  options: DeadlineForecastOptions = {},
): DeadlineForecast {
  const lookaheadSeconds =
    options.lookaheadSeconds ?? DEFAULT_DEADLINE_LOOKAHEAD_SECONDS;
  if (!Number.isFinite(lookaheadSeconds) || lookaheadSeconds < 0) {
    throw new Error(
      `lookaheadSeconds must be a non-negative finite number, got ${JSON.stringify(options.lookaheadSeconds)}`,
    );
  }

  const now = options.nowSeconds ?? Math.floor(Date.parse(status.now) / 1000);
  if (!Number.isFinite(now)) {
    throw new Error(`status.now must be a valid timestamp, got ${JSON.stringify(status.now)}`);
  }

  const horizon = now + lookaheadSeconds;
  const groups = emptyGroups();
  const excluded = { terminal: 0, beyondHorizon: 0 };

  for (const round of status.rounds) {
    if (round.status === "Settled" || round.status === "Voided") {
      excluded.terminal += 1;
      continue;
    }

    for (const kind of DEADLINE_KINDS) {
      if (!isDeadlineApplicable(round.status, kind)) continue;
      const deadline = deadlineFor(round, kind);
      const entry: DeadlineEntry = {
        roundId: round.roundId,
        kind,
        deadline,
        status: round.status,
      };

      if (deadline === null) {
        groups.unavailable.push(entry);
        continue;
      }
      if (deadline > horizon) {
        excluded.beyondHorizon += 1;
        continue;
      }
      groups[classifyUrgency(deadline, now)].push(entry);
    }
  }

  for (const key of Object.keys(groups) as DeadlineGroupKey[]) {
    groups[key].sort(compareDeadlineEntries);
  }

  return {
    now,
    lookaheadSeconds,
    horizon,
    groups,
    counts: {
      overdue: groups.overdue.length,
      imminent: groups.imminent.length,
      soon: groups.soon.length,
      upcoming: groups.upcoming.length,
      unavailable: groups.unavailable.length,
    },
    excluded,
  };
}

const DEADLINE_GROUP_LABELS: Array<[DeadlineGroupKey, string]> = [
  ["overdue", "Overdue"],
  ["imminent", "Imminent"],
  ["soon", "Soon"],
  ["upcoming", "Upcoming"],
  ["unavailable", "Unavailable"],
];

/** Stable JSON rendering of a forecast, for `--json` and scripting. */
export function formatDeadlineForecastJson(forecast: DeadlineForecast): string {
  return JSON.stringify(forecast, null, 2);
}

/** Human-readable rendering of a forecast for the keeper CLI. */
export function formatDeadlineForecast(forecast: DeadlineForecast): string {
  const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
  const lines = [
    `Deadline forecast — now ${iso(forecast.now)}, ` +
      `look-ahead ${forecast.lookaheadSeconds}s (until ${iso(forecast.horizon)})`,
  ];

  for (const [key, label] of DEADLINE_GROUP_LABELS) {
    const entries = forecast.groups[key];
    lines.push(`${label} (${entries.length})`);
    for (const entry of entries) {
      const when = entry.deadline === null ? "unavailable" : iso(entry.deadline);
      lines.push(
        `  round ${entry.roundId}  ${entry.kind.padEnd(6)}  ${when}  (${entry.status})`,
      );
    }
  }

  lines.push(
    `Excluded: ${forecast.excluded.terminal} terminal round(s), ` +
      `${forecast.excluded.beyondHorizon} deadline(s) beyond the look-ahead`,
  );
  return lines.join("\n");
}
