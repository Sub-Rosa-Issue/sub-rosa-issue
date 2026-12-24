// Copyright (c) 2026 Sub Rosa contributors
// Offline replay of recorded RoundStatusView snapshots to diagnose stalled,
// missing, or regressing reveal progress. Zero RPC or watch-queue dependencies.

import type { RoundStatus, RoundStatusView } from "./status.js";

export const DEFAULT_STALL_THRESHOLD_MS = 60_000;
export const MAX_REPLAY_SNAPSHOTS = 10_000;
export const MAX_REPLAY_BYTES = 5 * 1024 * 1024;

const VALID_ROUND_STATUSES = new Set<RoundStatus>([
  "Unknown",
  "Open",
  "Revealing",
  "Cleared",
  "Settled",
  "Voided",
  "NotFound",
]);

const TERMINAL_STATUSES = new Set<RoundStatus>(["Settled", "Voided"]);
const ROUND_ID_RE = /^[1-9]\d*$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export type ReplayDiagnosticCode =
  | "EXPECTED_WAIT"
  | "STALLED_REVEAL"
  | "REVEAL_COUNT_DECREASED"
  | "MISSING_OBSERVATION"
  | "REVEAL_RECOVERED"
  | "TERMINAL_TRANSITION";

export type ReplayValidationErrorCode =
  | "INPUT_TOO_LARGE"
  | "INVALID_SNAPSHOT"
  | "IDENTITY_MISMATCH"
  | "INVALID_TIMESTAMP"
  | "NON_MONOTONIC_TIMESTAMP"
  | "INVALID_OPTION";

export class ReplayValidationError extends Error {
  readonly name = "ReplayValidationError";

  constructor(
    readonly code: ReplayValidationErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

export interface RecordedStatusSnapshot {
  readonly roundId: string;
  readonly status: RoundStatus;
  readonly revealedCount: number | null;
  /** Committed bidders, when recorded. Tells a finished reveal phase from a stalled one. */
  readonly bidderCount?: number | null;
  readonly updatedAt: string;
  readonly contractId?: string;
  readonly network?: string;
}

export interface ReplayInterval {
  readonly from: string;
  readonly to: string;
  readonly durationMs: number;
  readonly observationCount: number;
}

export interface ReplayDiagnostic {
  readonly roundId: string;
  readonly code: ReplayDiagnosticCode;
  readonly status: RoundStatus;
  readonly interval: ReplayInterval;
  readonly revealedCount: number | null;
  readonly previousRevealedCount: number | null;
  readonly detail: string;
}

export interface RoundReplaySummary {
  readonly roundId: string;
  readonly observationCount: number;
  readonly finalStatus: RoundStatus;
  readonly finalRevealedCount: number | null;
  readonly stallCount: number;
  readonly decreaseCount: number;
  readonly missingCount: number;
  readonly recoveryCount: number;
  readonly terminalTransitioned: boolean;
  readonly diagnostics: readonly ReplayDiagnostic[];
}

export interface StatusReplayReport {
  readonly contractId: string | null;
  readonly network: string | null;
  readonly stallThresholdMs: number;
  readonly totalObservations: number;
  readonly roundCount: number;
  readonly hasIssues: boolean;
  readonly rounds: readonly RoundReplaySummary[];
  readonly diagnostics: readonly ReplayDiagnostic[];
}

export interface ReplayStatusOptions {
  readonly stallThresholdMs?: number;
  readonly maxSnapshots?: number;
  readonly maxBytes?: number;
  readonly expectedContractId?: string;
  readonly expectedNetwork?: string;
}

interface ValidatedObservation {
  readonly roundId: string;
  readonly status: RoundStatus;
  readonly revealedCount: number | null;
  readonly bidderCount: number | null;
  readonly updatedAt: string;
  readonly timestampMs: number;
  readonly contractId?: string;
  readonly network?: string;
}

interface ActiveInterval {
  status: RoundStatus;
  revealedCount: number;
  bidderCount: number | null;
  from: string;
  fromMs: number;
  to: string;
  toMs: number;
  observationCount: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStrictIsoTimestamp(raw: unknown, index: number): number {
  if (typeof raw !== "string" || !ISO_TIMESTAMP_RE.test(raw)) {
    throw new ReplayValidationError(
      "INVALID_TIMESTAMP",
      `snapshot[${index}].updatedAt must be an ISO-8601 timestamp with timezone`,
    );
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new ReplayValidationError(
      "INVALID_TIMESTAMP",
      `snapshot[${index}].updatedAt could not be parsed: "${raw}"`,
    );
  }
  return ms;
}

function validateNonNegativeIntOption(
  value: number | undefined,
  name: string,
  fallback: number,
  min = 0,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new ReplayValidationError(
      "INVALID_OPTION",
      `${name} must be a safe integer >= ${min}`,
    );
  }
  return value;
}

/**
 * Normalize raw parsed JSON into recorded snapshots, honoring envelope wrappers.
 */
export function extractRecordedSnapshots(input: unknown): {
  contractId: string | null;
  network: string | null;
  items: unknown[];
} {
  if (Array.isArray(input)) {
    return { contractId: null, network: null, items: input };
  }
  if (isPlainObject(input) && Array.isArray(input.snapshots)) {
    const contractId =
      typeof input.contractId === "string" && input.contractId.trim() !== ""
        ? input.contractId.trim()
        : null;
    const network =
      typeof input.network === "string" && input.network.trim() !== ""
        ? input.network.trim()
        : null;
    return { contractId, network, items: input.snapshots };
  }
  throw new ReplayValidationError(
    "INVALID_SNAPSHOT",
    "expected an array of status snapshots or an object with a snapshots array",
  );
}

function validateSnapshotEntry(
  raw: unknown,
  index: number,
  envelopeContractId: string | null,
  envelopeNetwork: string | null,
): ValidatedObservation {
  if (!isPlainObject(raw)) {
    throw new ReplayValidationError(
      "INVALID_SNAPSHOT",
      `snapshot[${index}] must be a non-null object`,
    );
  }

  const target = isPlainObject(raw.snapshot) ? raw.snapshot : raw;
  const entryContractId =
    typeof raw.contractId === "string" && raw.contractId.trim() !== ""
      ? raw.contractId.trim()
      : typeof target.contractId === "string" && target.contractId.trim() !== ""
        ? target.contractId.trim()
        : envelopeContractId ?? undefined;
  const entryNetwork =
    typeof raw.network === "string" && raw.network.trim() !== ""
      ? raw.network.trim()
      : typeof target.network === "string" && target.network.trim() !== ""
        ? target.network.trim()
        : envelopeNetwork ?? undefined;

  if (
    typeof raw.contractId === "string" &&
    typeof target.contractId === "string" &&
    raw.contractId.trim() !== target.contractId.trim()
  ) {
    throw new ReplayValidationError(
      "IDENTITY_MISMATCH",
      `snapshot[${index}] contractId disagrees between envelope and snapshot`,
    );
  }
  if (
    typeof raw.network === "string" &&
    typeof target.network === "string" &&
    raw.network.trim() !== target.network.trim()
  ) {
    throw new ReplayValidationError(
      "IDENTITY_MISMATCH",
      `snapshot[${index}] network disagrees between envelope and snapshot`,
    );
  }

  const roundId = target.roundId;
  if (typeof roundId !== "string" || !ROUND_ID_RE.test(roundId)) {
    throw new ReplayValidationError(
      "INVALID_SNAPSHOT",
      `snapshot[${index}].roundId must be a positive integer string`,
    );
  }

  const status = target.status;
  if (typeof status !== "string" || !VALID_ROUND_STATUSES.has(status as RoundStatus)) {
    throw new ReplayValidationError(
      "INVALID_SNAPSHOT",
      `snapshot[${index}].status is invalid: "${String(status)}"`,
    );
  }

  const revealedCount = target.revealedCount;
  if (
    revealedCount !== null &&
    (typeof revealedCount !== "number" ||
      !Number.isSafeInteger(revealedCount) ||
      revealedCount < 0)
  ) {
    throw new ReplayValidationError(
      "INVALID_SNAPSHOT",
      `snapshot[${index}].revealedCount must be a non-negative integer or null`,
    );
  }

  // Optional and informational: anything but a count means "not recorded".
  const bidderCount =
    typeof target.bidderCount === "number" && Number.isSafeInteger(target.bidderCount)
      ? target.bidderCount
      : null;

  const timestampMs = parseStrictIsoTimestamp(target.updatedAt, index);

  return {
    roundId,
    status: status as RoundStatus,
    revealedCount,
    bidderCount,
    updatedAt: target.updatedAt as string,
    timestampMs,
    ...(entryContractId !== undefined ? { contractId: entryContractId } : {}),
    ...(entryNetwork !== undefined ? { network: entryNetwork } : {}),
  };
}

function classifyUnchangedInterval(
  roundId: string,
  interval: ActiveInterval,
  stallThresholdMs: number,
): ReplayDiagnostic | null {
  if (interval.observationCount < 2) return null;
  const durationMs = interval.toMs - interval.fromMs;

  // Once every bidder has revealed the count cannot change, and the contract
  // only allows `clear` after the reveal deadline. That wait is not a stall.
  const allRevealed =
    interval.bidderCount !== null && interval.revealedCount >= interval.bidderCount;

  if (interval.status === "Revealing" && !allRevealed && durationMs >= stallThresholdMs) {
    return {
      roundId,
      code: "STALLED_REVEAL",
      status: interval.status,
      interval: {
        from: interval.from,
        to: interval.to,
        durationMs,
        observationCount: interval.observationCount,
      },
      revealedCount: interval.revealedCount,
      previousRevealedCount: interval.revealedCount,
      detail: `revealedCount stayed at ${interval.revealedCount} for ${durationMs}ms (threshold ${stallThresholdMs}ms)`,
    };
  }

  if (!TERMINAL_STATUSES.has(interval.status)) {
    return {
      roundId,
      code: "EXPECTED_WAIT",
      status: interval.status,
      interval: {
        from: interval.from,
        to: interval.to,
        durationMs,
        observationCount: interval.observationCount,
      },
      revealedCount: interval.revealedCount,
      previousRevealedCount: interval.revealedCount,
      detail: `revealedCount stayed at ${interval.revealedCount} for ${durationMs}ms while ${interval.status}`,
    };
  }

  return null;
}

/**
 * Replay recorded `RoundStatusView` snapshots offline and diagnose stalled,
 * missing, or backward-moving reveal progress per round.
 */
export function replayStatusSnapshots(
  input:
    | readonly (RoundStatusView | RecordedStatusSnapshot)[]
    | { contractId?: string; network?: string; snapshots: readonly (RoundStatusView | RecordedStatusSnapshot)[] },
  options: ReplayStatusOptions = {},
): StatusReplayReport {
  const stallThresholdMs = validateNonNegativeIntOption(
    options.stallThresholdMs,
    "stallThresholdMs",
    DEFAULT_STALL_THRESHOLD_MS,
    1,
  );
  const maxSnapshots = validateNonNegativeIntOption(
    options.maxSnapshots,
    "maxSnapshots",
    MAX_REPLAY_SNAPSHOTS,
    1,
  );

  const { contractId: envelopeContractId, network: envelopeNetwork, items } =
    extractRecordedSnapshots(input);

  if (items.length > maxSnapshots) {
    throw new ReplayValidationError(
      "INPUT_TOO_LARGE",
      `snapshot count ${items.length} exceeds maximum ${maxSnapshots}`,
    );
  }

  let observedContractId: string | null =
    options.expectedContractId ?? envelopeContractId;
  let observedNetwork: string | null =
    options.expectedNetwork ?? envelopeNetwork;

  const byRound = new Map<string, ValidatedObservation[]>();

  for (let i = 0; i < items.length; i += 1) {
    const obs = validateSnapshotEntry(
      items[i],
      i,
      envelopeContractId,
      envelopeNetwork,
    );

    if (obs.contractId !== undefined) {
      if (observedContractId === null) {
        observedContractId = obs.contractId;
      } else if (observedContractId !== obs.contractId) {
        throw new ReplayValidationError(
          "IDENTITY_MISMATCH",
          `snapshot[${i}] contractId "${obs.contractId}" does not match "${observedContractId}"`,
        );
      }
    }

    if (obs.network !== undefined) {
      if (observedNetwork === null) {
        observedNetwork = obs.network;
      } else if (observedNetwork !== obs.network) {
        throw new ReplayValidationError(
          "IDENTITY_MISMATCH",
          `snapshot[${i}] network "${obs.network}" does not match "${observedNetwork}"`,
        );
      }
    }

    const roundObs = byRound.get(obs.roundId) ?? [];
    if (roundObs.length > 0) {
      const prev = roundObs[roundObs.length - 1]!;
      if (obs.timestampMs < prev.timestampMs) {
        throw new ReplayValidationError(
          "NON_MONOTONIC_TIMESTAMP",
          `round ${obs.roundId} timestamp moved backward from ${prev.updatedAt} to ${obs.updatedAt}`,
        );
      }
    }
    roundObs.push(obs);
    byRound.set(obs.roundId, roundObs);
  }

  const sortedRoundIds = [...byRound.keys()].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
  );

  const rounds: RoundReplaySummary[] = [];
  const allDiagnostics: ReplayDiagnostic[] = [];

  for (const roundId of sortedRoundIds) {
    const observations = byRound.get(roundId)!;
    const roundDiagnostics: ReplayDiagnostic[] = [];

    let activeInterval: ActiveInterval | null = null;
    let lastKnownCount: number | null = null;
    let lastKnownTimestamp: string | null = null;
    let lastKnownMs: number | null = null;
    let prevStatus: RoundStatus | null = null;
    let prevTimestamp: string | null = null;
    let prevMs: number | null = null;
    let needsRecovery = false;
    let terminalTransitioned = false;

    const flushInterval = () => {
      if (!activeInterval) return;
      const diag = classifyUnchangedInterval(
        roundId,
        activeInterval,
        stallThresholdMs,
      );
      if (diag) {
        roundDiagnostics.push(diag);
        if (diag.code === "STALLED_REVEAL") {
          needsRecovery = true;
        }
      }
      activeInterval = null;
    };

    for (const obs of observations) {
      const enteringTerminal =
        TERMINAL_STATUSES.has(obs.status) &&
        prevStatus !== null &&
        !TERMINAL_STATUSES.has(prevStatus);

      if (enteringTerminal) {
        flushInterval();
        terminalTransitioned = true;
        const from = prevTimestamp ?? obs.updatedAt;
        const fromMs = prevMs ?? obs.timestampMs;
        roundDiagnostics.push({
          roundId,
          code: "TERMINAL_TRANSITION",
          status: obs.status,
          interval: {
            from,
            to: obs.updatedAt,
            durationMs: obs.timestampMs - fromMs,
            observationCount: 1,
          },
          revealedCount: obs.revealedCount,
          previousRevealedCount: lastKnownCount,
          detail: `round transitioned from ${prevStatus} to ${obs.status}`,
        });
        lastKnownCount = obs.revealedCount ?? lastKnownCount;
        if (obs.revealedCount !== null) {
          lastKnownTimestamp = obs.updatedAt;
          lastKnownMs = obs.timestampMs;
        }
        needsRecovery = false;
        prevStatus = obs.status;
        prevTimestamp = obs.updatedAt;
        prevMs = obs.timestampMs;
        continue;
      }

      if (TERMINAL_STATUSES.has(obs.status)) {
        // Already terminal — do not diagnose terminal snapshots as stalls.
        prevStatus = obs.status;
        prevTimestamp = obs.updatedAt;
        prevMs = obs.timestampMs;
        continue;
      }

      if (obs.revealedCount === null) {
        flushInterval();
        needsRecovery = true;
        roundDiagnostics.push({
          roundId,
          code: "MISSING_OBSERVATION",
          status: obs.status,
          interval: {
            from: obs.updatedAt,
            to: obs.updatedAt,
            durationMs: 0,
            observationCount: 1,
          },
          revealedCount: null,
          previousRevealedCount: lastKnownCount,
          detail: "revealedCount was null (observation missing)",
        });
        prevStatus = obs.status;
        prevTimestamp = obs.updatedAt;
        prevMs = obs.timestampMs;
        continue;
      }

      if (lastKnownCount === null) {
        lastKnownCount = obs.revealedCount;
        lastKnownTimestamp = obs.updatedAt;
        lastKnownMs = obs.timestampMs;
        activeInterval = {
          status: obs.status,
          revealedCount: obs.revealedCount,
          bidderCount: obs.bidderCount,
          from: obs.updatedAt,
          fromMs: obs.timestampMs,
          to: obs.updatedAt,
          toMs: obs.timestampMs,
          observationCount: 1,
        };
      } else if (obs.revealedCount < lastKnownCount) {
        flushInterval();
        needsRecovery = true;
        const from = lastKnownTimestamp ?? obs.updatedAt;
        const fromMs = lastKnownMs ?? obs.timestampMs;
        roundDiagnostics.push({
          roundId,
          code: "REVEAL_COUNT_DECREASED",
          status: obs.status,
          interval: {
            from,
            to: obs.updatedAt,
            durationMs: obs.timestampMs - fromMs,
            observationCount: 2,
          },
          revealedCount: obs.revealedCount,
          previousRevealedCount: lastKnownCount,
          detail: `revealedCount decreased from ${lastKnownCount} to ${obs.revealedCount}`,
        });
        lastKnownCount = obs.revealedCount;
        lastKnownTimestamp = obs.updatedAt;
        lastKnownMs = obs.timestampMs;
        activeInterval = {
          status: obs.status,
          revealedCount: obs.revealedCount,
          bidderCount: obs.bidderCount,
          from: obs.updatedAt,
          fromMs: obs.timestampMs,
          to: obs.updatedAt,
          toMs: obs.timestampMs,
          observationCount: 1,
        };
      } else if (obs.revealedCount > lastKnownCount) {
        flushInterval();
        if (needsRecovery) {
          const from = lastKnownTimestamp ?? obs.updatedAt;
          const fromMs = lastKnownMs ?? obs.timestampMs;
          roundDiagnostics.push({
            roundId,
            code: "REVEAL_RECOVERED",
            status: obs.status,
            interval: {
              from,
              to: obs.updatedAt,
              durationMs: obs.timestampMs - fromMs,
              observationCount: 2,
            },
            revealedCount: obs.revealedCount,
            previousRevealedCount: lastKnownCount,
            detail: `revealedCount recovered from ${lastKnownCount} to ${obs.revealedCount}`,
          });
          needsRecovery = false;
        }
        lastKnownCount = obs.revealedCount;
        lastKnownTimestamp = obs.updatedAt;
        lastKnownMs = obs.timestampMs;
        activeInterval = {
          status: obs.status,
          revealedCount: obs.revealedCount,
          bidderCount: obs.bidderCount,
          from: obs.updatedAt,
          fromMs: obs.timestampMs,
          to: obs.updatedAt,
          toMs: obs.timestampMs,
          observationCount: 1,
        };
      } else {
        // Count unchanged.
        if (activeInterval && activeInterval.status === obs.status) {
          activeInterval.to = obs.updatedAt;
          activeInterval.toMs = obs.timestampMs;
          activeInterval.bidderCount = obs.bidderCount ?? activeInterval.bidderCount;
          activeInterval.observationCount += 1;
        } else {
          flushInterval();
          activeInterval = {
            status: obs.status,
            revealedCount: obs.revealedCount,
            bidderCount: obs.bidderCount,
            from: obs.updatedAt,
            fromMs: obs.timestampMs,
            to: obs.updatedAt,
            toMs: obs.timestampMs,
            observationCount: 1,
          };
        }
        lastKnownTimestamp = obs.updatedAt;
        lastKnownMs = obs.timestampMs;
      }

      prevStatus = obs.status;
      prevTimestamp = obs.updatedAt;
      prevMs = obs.timestampMs;
    }

    flushInterval();

    const lastObs = observations[observations.length - 1]!;
    const stallCount = roundDiagnostics.filter((d) => d.code === "STALLED_REVEAL").length;
    const decreaseCount = roundDiagnostics.filter((d) => d.code === "REVEAL_COUNT_DECREASED").length;
    const missingCount = roundDiagnostics.filter((d) => d.code === "MISSING_OBSERVATION").length;
    const recoveryCount = roundDiagnostics.filter((d) => d.code === "REVEAL_RECOVERED").length;

    rounds.push({
      roundId,
      observationCount: observations.length,
      finalStatus: lastObs.status,
      finalRevealedCount: lastObs.revealedCount,
      stallCount,
      decreaseCount,
      missingCount,
      recoveryCount,
      terminalTransitioned,
      diagnostics: roundDiagnostics,
    });

    allDiagnostics.push(...roundDiagnostics);
  }

  const hasIssues = allDiagnostics.some(
    (d) =>
      d.code === "STALLED_REVEAL" ||
      d.code === "REVEAL_COUNT_DECREASED" ||
      d.code === "MISSING_OBSERVATION",
  );

  return {
    contractId: observedContractId,
    network: observedNetwork,
    stallThresholdMs,
    totalObservations: items.length,
    roundCount: rounds.length,
    hasIssues,
    rounds,
    diagnostics: allDiagnostics,
  };
}

export function formatReplayReportJson(report: StatusReplayReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatReplayReportText(report: StatusReplayReport): string {
  const lines: string[] = [];
  lines.push(
    `Keeper status replay: ${report.hasIssues ? "issues detected" : "ok"} (${report.roundCount} round(s), ${report.totalObservations} snapshot(s), stallThresholdMs=${report.stallThresholdMs})`,
  );
  if (report.contractId) lines.push(`Contract: ${report.contractId}`);
  if (report.network) lines.push(`Network: ${report.network}`);

  for (const round of report.rounds) {
    lines.push("");
    lines.push(
      `Round ${round.roundId}: finalStatus=${round.finalStatus} finalRevealedCount=${round.finalRevealedCount ?? "null"} stalls=${round.stallCount} decreases=${round.decreaseCount} missing=${round.missingCount} recoveries=${round.recoveryCount}`,
    );
    if (round.diagnostics.length === 0) {
      lines.push("  - no notable intervals");
      continue;
    }
    for (const d of round.diagnostics) {
      lines.push(
        `  - [${d.code}] round=${d.roundId} interval=${d.interval.from}..${d.interval.to} (${d.interval.durationMs}ms, obs=${d.interval.observationCount}) ${d.detail}`,
      );
    }
  }

  return lines.join("\n");
}
