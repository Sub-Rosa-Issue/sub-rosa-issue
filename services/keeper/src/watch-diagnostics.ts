// Copyright (c) 2026 Sub Rosa contributors
// Bounded in-memory history of watch-loop round attempts.
//
// Operators use this to tell whether the same keeper step is failing again
// and again, or whether a round has moved on to a later step. The history is
// deliberately small and safe to expose: it records only the round id, step,
// timestamp, duration and a stable outcome category. Raw errors and
// transaction payloads never enter the buffer.

import { systemClock, type Clock } from "@sub-rosa/time";
import type { KeeperStep } from "./checkpoint.js";
import { normalizeRoundId, type RoundIdInput } from "./store.js";

export type WatchAttemptStep = KeeperStep | "watch";

/** Stable categories an operator can group or alert on. */
export type WatchAttemptOutcome =
  | "success"
  | "retryable_failure"
  | "definitive_failure"
  | "shutdown_timeout";

export interface WatchAttemptRecord {
  roundId: string;
  step: WatchAttemptStep;
  /** ISO-8601 timestamp for when the attempt started. */
  timestamp: string;
  durationMs: number;
  outcome: WatchAttemptOutcome;
}

export interface RecordWatchAttemptInput {
  roundId: RoundIdInput;
  step: WatchAttemptStep;
  timestamp?: string;
  durationMs: number;
  outcome: WatchAttemptOutcome;
}

export interface WatchDiagnosticHistoryOptions {
  /** Maximum attempts kept in memory across all rounds. Default 200. */
  capacity?: number;
  /** Largest page a read-only per-round view may return. Default 50. */
  maxPageSize?: number;
  /** Injectable wall clock used when an attempt has no timestamp. */
  clock?: Clock;
}

export interface RoundAttemptsPageOptions {
  limit?: number;
}

export interface RoundAttemptsView {
  roundId: string;
  /** Newest-first attempts for this round, capped at `limit`. */
  attempts: WatchAttemptRecord[];
  /** Total attempts for this round currently held in the buffer. */
  total: number;
  limit: number;
  maxPageSize: number;
  capacity: number;
}

export const DEFAULT_WATCH_DIAGNOSTIC_CAPACITY = 200;
export const DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE = 50;

function positiveInteger(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

export class WatchDiagnosticHistory {
  private readonly capacity: number;
  private readonly maxPageSize: number;
  private readonly clock: Clock;
  private readonly entries: WatchAttemptRecord[] = [];

  constructor(options: WatchDiagnosticHistoryOptions = {}) {
    this.capacity = positiveInteger(
      options.capacity ?? DEFAULT_WATCH_DIAGNOSTIC_CAPACITY,
      "capacity",
    );
    this.maxPageSize = positiveInteger(
      options.maxPageSize ?? DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE,
      "maxPageSize",
    );
    this.clock = options.clock ?? systemClock;
  }

  /** Append one attempt, evicting the oldest entry when the buffer is full. */
  public record(input: RecordWatchAttemptInput): void {
    const record: WatchAttemptRecord = {
      roundId: normalizeRoundId(input.roundId),
      step: input.step,
      timestamp: input.timestamp ?? this.clock.toISOString(),
      durationMs: Math.max(0, Math.trunc(input.durationMs)),
      outcome: input.outcome,
    };
    this.entries.push(record);
    while (this.entries.length > this.capacity) {
      this.entries.shift();
    }
  }

  /**
   * Read-only, newest-first attempt view for one round. `limit` is clamped to
   * the constructor's `maxPageSize` so callers cannot request an unbounded page.
   */
  public forRound(
    roundId: RoundIdInput,
    options: RoundAttemptsPageOptions = {},
  ): RoundAttemptsView {
    const id = normalizeRoundId(roundId);
    const requested = options.limit ?? this.maxPageSize;
    const limit = Math.min(positiveInteger(requested, "limit"), this.maxPageSize);
    const matching = this.entries.filter((entry) => entry.roundId === id);
    const attempts = matching
      .slice(-limit)
      .reverse()
      .map((entry) => ({ ...entry }));
    return {
      roundId: id,
      attempts,
      total: matching.length,
      limit,
      maxPageSize: this.maxPageSize,
      capacity: this.capacity,
    };
  }

  /** Number of attempts currently held in the buffer. */
  public size(): number {
    return this.entries.length;
  }

  /** Maximum number of attempts the buffer can hold. */
  public getCapacity(): number {
    return this.capacity;
  }

  /** Largest page `forRound` can return. */
  public getMaxPageSize(): number {
    return this.maxPageSize;
  }
}

/** An empty per-round view, used when diagnostics are not configured. */
export function emptyRoundAttemptsView(
  roundId: string,
  maxPageSize: number = DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE,
  capacity: number = DEFAULT_WATCH_DIAGNOSTIC_CAPACITY,
): RoundAttemptsView {
  return {
    roundId,
    attempts: [],
    total: 0,
    limit: maxPageSize,
    maxPageSize,
    capacity,
  };
}
