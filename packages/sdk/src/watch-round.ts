// SPDX-License-Identifier: MIT
// Watch a keeper round until it settles (or voids), as an async iterator over
// meaningful changes. Built on `KeeperStatusClient.getRound` plus the
// round-status classifiers: each poll is one `getRound` call, identical reads
// are suppressed, transient failures back off, and iteration stops on a
// terminal status, cancellation, or an explicit time budget.

import {
  systemClock,
  systemScheduler,
  type Clock,
  type Scheduler,
  type TimerHandle,
} from "@sub-rosa/time";
import { isTerminalRoundStatus } from "./round-status.js";
import type { KeeperRoundStatusView } from "./status.js";
import {
  KeeperStatusTimeoutError,
  StatusApiError,
  StatusJsonParseError,
  StatusRedirectError,
  StatusResponseTooLargeError,
} from "./status-client.js";

/**
 * The slice of {@link KeeperStatusClient} the watcher needs. Any object with a
 * compatible `getRound` works; when it also exposes a `scheduler` (as
 * `KeeperStatusClient` does) that scheduler drives the poll/backoff waits
 * unless {@link WatchKeeperRoundOptions.scheduler} overrides it.
 */
export interface KeeperRoundWatchSource {
  getRound(
    roundId: number | bigint | string,
    signal?: AbortSignal,
  ): Promise<KeeperRoundStatusView>;
  readonly scheduler?: Scheduler;
}

export interface WatchKeeperRoundOptions {
  /** Cancels the watch: an in-flight request and any pending wait are aborted. */
  signal?: AbortSignal;
  /** Wait between successful polls. Default 2000. */
  pollIntervalMs?: number;
  /**
   * First wait after a transient failure; each consecutive failure multiplies
   * it by {@link WatchKeeperRoundOptions.backoffMultiplier}. Default: the poll
   * interval. Reset to this value after any successful read.
   */
  initialBackoffMs?: number;
  /**
   * Cap on the backoff wait, however many failures in a row. Default: the
   * larger of 30000 and `initialBackoffMs`. A cap below `initialBackoffMs`
   * simply wins from the first failure.
   */
  maxBackoffMs?: number;
  /** Growth factor per consecutive transient failure. Default 2, must be >= 1. */
  backoffMultiplier?: number;
  /**
   * Explicit time budget, measured from the first `next()` call. When it
   * expires — during a wait or an in-flight request — iteration throws
   * {@link WatchRoundTimeoutError} instead of polling again, so a budget stop
   * is never mistaken for settlement. Unset means no budget: the watch runs
   * until terminal, cancelled, or the consumer stops iterating.
   */
  maxDurationMs?: number;
  /** Injectable scheduler for waits and the budget timer. Default: the source's, else the system scheduler. */
  scheduler?: Scheduler;
  /** Injectable clock paired with `scheduler` for the budget. Default: the system clock. */
  clock?: Pick<Clock, "nowMs">;
}

/**
 * The iterator returned by {@link watchKeeperRound}. Unlike a bare
 * `AsyncIterableIterator`, `return()` and `throw()` are always present:
 * `return()` aborts any in-flight request or pending wait and releases its
 * timers, even while a `next()` call is still pending.
 */
export interface WatchKeeperRoundIterator
  extends AsyncIterableIterator<KeeperRoundStatusView> {
  return(): Promise<IteratorResult<KeeperRoundStatusView>>;
  throw(error?: unknown): Promise<IteratorResult<KeeperRoundStatusView>>;
}

/** Raised when a watch exhausts its `maxDurationMs` budget before a terminal status. */
export class WatchRoundTimeoutError extends Error {
  readonly name = "WatchRoundTimeoutError";
  readonly roundId: string;
  readonly maxDurationMs: number;
  /** Last meaningful snapshot emitted (or read), if any. */
  readonly lastView: KeeperRoundStatusView | null;

  constructor(
    roundId: number | bigint | string,
    maxDurationMs: number,
    lastView: KeeperRoundStatusView | null = null,
  ) {
    super(`watching round ${roundId} exceeded its ${maxDurationMs}ms budget before settlement`);
    this.roundId = String(roundId);
    this.maxDurationMs = maxDurationMs;
    this.lastView = lastView;
  }
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Whether a failed `getRound` is worth retrying after a backoff.
 *
 * Transient: a request timeout, HTTP 429 or 5xx, and transport failures
 * (`fetch` rejecting with a `TypeError`, or a known network error code such
 * as `ECONNRESET` on the error or its `cause`).
 *
 * Permanent — surfaced immediately, never retried: any other HTTP status
 * (including 404 for a round the keeper does not know), a malformed or
 * oversized body, a refused redirect, an abort, and anything unrecognised.
 */
export function isTransientKeeperStatusError(error: unknown): boolean {
  if (error instanceof KeeperStatusTimeoutError) return true;
  if (
    error instanceof StatusJsonParseError ||
    error instanceof StatusRedirectError ||
    error instanceof StatusResponseTooLargeError
  ) {
    return false;
  }
  if (error instanceof StatusApiError) {
    return error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error && error.name === "AbortError") return false;
  if (error instanceof TypeError) return true;
  const code = errorCode(error);
  return code !== undefined && TRANSIENT_ERROR_CODES.has(code);
}

/**
 * Fields whose change is worth emitting. `updatedAt` and `retryCount` move on
 * (nearly) every keeper read without telling the consumer anything new, so
 * they are deliberately excluded; status, phase, reveal progress, settlement
 * and the winner fields are all included.
 */
function fingerprint(view: KeeperRoundStatusView): string {
  return JSON.stringify([
    view.status,
    view.phase,
    view.nextAction,
    view.commitDeadline,
    view.revealDeadline,
    view.revealRound,
    view.revealReady,
    view.commitClosed,
    view.revealWindowOpen,
    view.voidableAfter,
    view.bidderCount,
    view.revealedCount,
    view.winner,
    view.winningValue,
    view.clearingRule,
    view.settlement,
    view.lastKeeperAction,
    view.lastError,
  ]);
}

interface ResolvedOptions {
  signal?: AbortSignal;
  pollIntervalMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  backoffMultiplier: number;
  maxDurationMs?: number;
  scheduler: Scheduler;
  clock: Pick<Clock, "nowMs">;
}

function positiveFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return value;
}

function resolveOptions(
  source: KeeperRoundWatchSource,
  options: WatchKeeperRoundOptions,
): ResolvedOptions {
  const pollIntervalMs = positiveFinite("pollIntervalMs", options.pollIntervalMs ?? 2_000);
  const initialBackoffMs = positiveFinite(
    "initialBackoffMs",
    options.initialBackoffMs ?? pollIntervalMs,
  );
  const maxBackoffMs = positiveFinite(
    "maxBackoffMs",
    options.maxBackoffMs ?? Math.max(30_000, initialBackoffMs),
  );
  const backoffMultiplier = options.backoffMultiplier ?? 2;
  if (!Number.isFinite(backoffMultiplier) || backoffMultiplier < 1) {
    throw new Error("backoffMultiplier must be a finite number >= 1");
  }
  const maxDurationMs =
    options.maxDurationMs === undefined
      ? undefined
      : positiveFinite("maxDurationMs", options.maxDurationMs);
  const scheduler = options.scheduler ?? source.scheduler ?? systemScheduler;
  if (
    typeof scheduler?.sleep !== "function" ||
    typeof scheduler?.setTimeout !== "function" ||
    typeof scheduler?.clear !== "function"
  ) {
    throw new Error("scheduler must provide sleep, setTimeout and clear");
  }
  const clock = options.clock ?? systemClock;
  if (typeof clock?.nowMs !== "function") {
    throw new Error("clock must provide nowMs");
  }
  return {
    signal: options.signal,
    pollIntervalMs,
    initialBackoffMs,
    maxBackoffMs,
    backoffMultiplier,
    maxDurationMs,
    scheduler,
    clock,
  };
}

/**
 * Watch a keeper round until settlement, yielding each meaningful change.
 *
 * The first snapshot is emitted as soon as it is read; after that a snapshot
 * is emitted only when a relevant field changes (status, phase, reveal
 * progress, settlement, winner, deadlines, keeper error/action — but not
 * `updatedAt`/`retryCount`, which move on every read). Polls are strictly
 * sequential: at most one request is ever in flight, however slowly the
 * consumer iterates or however often it calls `next()`.
 *
 * Iteration ends after emitting a terminal view (`Settled` or `Voided`).
 * Error-status views are handled by meaning: `Unknown` (the keeper has not
 * resolved the round yet) is emitted and polling continues, while `NotFound`
 * (the round does not exist on-chain) is emitted and iteration then ends —
 * retrying cannot create the round. An HTTP 404 from `getRound` is instead a
 * permanent failure and is thrown.
 *
 * Transient failures (see {@link isTransientKeeperStatusError}) are retried
 * after a capped exponential backoff; permanent failures throw immediately.
 * Aborting `options.signal` aborts any in-flight request or pending wait and
 * throws the signal's reason. Exhausting `maxDurationMs` throws
 * {@link WatchRoundTimeoutError}. Breaking out of the loop (or calling
 * `return()`) aborts the in-flight request and releases every timer and
 * listener, including while a wait or request is still pending.
 *
 * @example
 * ```ts
 * import { KeeperStatusClient, watchKeeperRound } from "@sub-rosa/sdk";
 *
 * const keeper = new KeeperStatusClient({ baseURL: "https://keeper.example" });
 * const stop = new AbortController();
 * for await (const round of watchKeeperRound(keeper, 7n, {
 *   signal: stop.signal,
 *   pollIntervalMs: 2_000,
 *   maxDurationMs: 10 * 60_000,
 * })) {
 *   console.log(round.status, round.revealedCount, round.settlement);
 *   // Iteration ends by itself once the round is Settled or Voided.
 * }
 * ```
 */
export function watchKeeperRound(
  source: KeeperRoundWatchSource,
  roundId: number | bigint | string,
  options: WatchKeeperRoundOptions = {},
): WatchKeeperRoundIterator {
  if (!source || typeof source.getRound !== "function") {
    throw new Error("watchKeeperRound requires a source with getRound(roundId, signal)");
  }
  if (typeof roundId === "string" && roundId.trim() === "") {
    throw new Error("roundId must not be empty");
  }
  return new WatchRoundIterator(source, roundId, resolveOptions(source, options));
}

class WatchRoundIterator implements WatchKeeperRoundIterator {
  readonly #source: KeeperRoundWatchSource;
  readonly #roundId: number | bigint | string;
  readonly #options: ResolvedOptions;
  readonly #controller = new AbortController();
  /** Rejects the moment the internal controller aborts, whatever the cause. */
  readonly #aborted: Promise<never>;

  #tail: Promise<unknown> = Promise.resolve();
  #started = false;
  #finished = false;
  #closed = false;
  #callerAborted = false;
  #budgetExpired = false;
  #startedAtMs = 0;
  /** Sum of waits that ran to completion; a floor for elapsed time when the
   * scheduler is fake but the clock is not (or vice versa). */
  #waitedMs = 0;
  #budgetTimer: TimerHandle | null = null;
  #consecutiveFailures = 0;
  #lastFingerprint: string | null = null;
  #lastView: KeeperRoundStatusView | null = null;
  /**
   * Poll-interval wait started when a view is emitted, so the interval runs
   * while the consumer processes the view instead of only after it asks for
   * the next one. Never rejects: the outcome is replayed by the next step.
   */
  #pendingWait: Promise<{ closed: boolean; error?: unknown }> | null = null;

  readonly #onCallerAbort = (): void => {
    this.#callerAborted = true;
    this.#controller.abort(this.#options.signal?.reason);
  };

  constructor(
    source: KeeperRoundWatchSource,
    roundId: number | bigint | string,
    options: ResolvedOptions,
  ) {
    this.#source = source;
    this.#roundId = roundId;
    this.#options = options;
    this.#aborted = new Promise<never>((_resolve, reject) => {
      this.#controller.signal.addEventListener(
        "abort",
        () => reject(this.#controller.signal.reason),
        { once: true },
      );
    });
    // The rejection is consumed by whichever race is active; this handler
    // keeps an abort that lands while suspended at a yield from surfacing as
    // an unhandled rejection.
    this.#aborted.catch(() => {});
  }

  [Symbol.asyncIterator](): WatchKeeperRoundIterator {
    return this;
  }

  next(): Promise<IteratorResult<KeeperRoundStatusView>> {
    return this.#enqueue(() => this.#step());
  }

  return(): Promise<IteratorResult<KeeperRoundStatusView>> {
    if (!this.#finished) {
      // Abort now, not when the queue drains, so a pending wait or request is
      // released promptly even though this promise settles after it.
      this.#closed = true;
      this.#controller.abort(new DOMException("Aborted", "AbortError"));
    }
    return this.#enqueue(async () => {
      this.#finish();
      return { done: true, value: undefined };
    });
  }

  throw(error?: unknown): Promise<IteratorResult<KeeperRoundStatusView>> {
    if (!this.#finished) {
      this.#closed = true;
      this.#controller.abort(new DOMException("Aborted", "AbortError"));
    }
    return this.#enqueue(async () => {
      this.#finish();
      throw error;
    });
  }

  /** Serialise next/return/throw so at most one poll is ever in flight. */
  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(run);
    this.#tail = result.catch(() => {});
    return result;
  }

  #start(): void {
    this.#started = true;
    this.#startedAtMs = this.#options.clock.nowMs();
    const { signal, maxDurationMs, scheduler } = this.#options;
    signal?.addEventListener("abort", this.#onCallerAbort, { once: true });
    if (signal?.aborted) this.#onCallerAbort();
    if (maxDurationMs !== undefined) {
      this.#budgetTimer = scheduler.setTimeout(() => {
        this.#budgetExpired = true;
        this.#controller.abort(
          new WatchRoundTimeoutError(this.#roundId, maxDurationMs, this.#lastView),
        );
      }, maxDurationMs);
    }
  }

  /** Release the budget timer and the caller-signal listener. Idempotent. */
  #finish(): void {
    this.#finished = true;
    if (this.#budgetTimer !== null) {
      this.#options.scheduler.clear(this.#budgetTimer);
      this.#budgetTimer = null;
    }
    this.#options.signal?.removeEventListener("abort", this.#onCallerAbort);
  }

  #elapsedMs(): number {
    return Math.max(this.#options.clock.nowMs() - this.#startedAtMs, this.#waitedMs);
  }

  /**
   * Why iteration must stop before another poll, if it must. `closed` (the
   * consumer broke out) ends quietly; cancellation and budget expiry throw so
   * they cannot be mistaken for settlement.
   */
  #stopReason(): "closed" | Error | null {
    if (this.#closed) return "closed";
    if (this.#callerAborted || this.#options.signal?.aborted) {
      return this.#options.signal?.reason ?? new DOMException("Aborted", "AbortError");
    }
    const { maxDurationMs } = this.#options;
    if (
      maxDurationMs !== undefined &&
      (this.#budgetExpired || this.#elapsedMs() >= maxDurationMs)
    ) {
      return new WatchRoundTimeoutError(this.#roundId, maxDurationMs, this.#lastView);
    }
    return null;
  }

  async #step(): Promise<IteratorResult<KeeperRoundStatusView>> {
    if (this.#finished) return { done: true, value: undefined };
    if (!this.#started) this.#start();
    try {
      for (;;) {
        const stop = this.#stopReason();
        if (stop === "closed") {
          this.#finish();
          return { done: true, value: undefined };
        }
        if (stop !== null) throw stop;

        if (this.#pendingWait !== null) {
          const outcome = await this.#pendingWait;
          this.#pendingWait = null;
          if (outcome.error !== undefined) throw outcome.error;
          if (outcome.closed) {
            this.#finish();
            return { done: true, value: undefined };
          }
          continue;
        }

        let view: KeeperRoundStatusView;
        try {
          view = await Promise.race([
            this.#source.getRound(this.#roundId, this.#controller.signal),
            this.#aborted,
          ]);
        } catch (error) {
          const interrupted = this.#stopReason();
          if (interrupted === "closed") {
            this.#finish();
            return { done: true, value: undefined };
          }
          if (interrupted !== null) throw interrupted;
          if (!isTransientKeeperStatusError(error)) throw error;
          this.#consecutiveFailures += 1;
          const backoff = Math.min(
            this.#options.maxBackoffMs,
            this.#options.initialBackoffMs *
              this.#options.backoffMultiplier ** (this.#consecutiveFailures - 1),
          );
          if (!(await this.#wait(backoff))) {
            this.#finish();
            return { done: true, value: undefined };
          }
          continue;
        }

        this.#consecutiveFailures = 0;
        this.#lastView = view;
        const print = fingerprint(view);
        const changed = print !== this.#lastFingerprint;
        this.#lastFingerprint = print;
        // NotFound is definitive (the round does not exist), so it ends the
        // watch like a terminal status once emitted; Unknown only means the
        // keeper has not resolved the round yet, so polling continues.
        const final = isTerminalRoundStatus(view.status) || view.status === "NotFound";
        if (changed) {
          if (final) {
            // Release timers/listeners before handing over a final view: the
            // watch is over even if the consumer never asks for the next item.
            this.#finish();
          } else {
            this.#pendingWait = this.#wait(this.#options.pollIntervalMs).then(
              (ok) => ({ closed: !ok }),
              (error: unknown) => ({ closed: false, error }),
            );
          }
          return { done: false, value: view };
        }
        if (final) {
          this.#finish();
          return { done: true, value: undefined };
        }
        if (!(await this.#wait(this.#options.pollIntervalMs))) {
          this.#finish();
          return { done: true, value: undefined };
        }
      }
    } catch (error) {
      this.#finish();
      throw error;
    }
  }

  /**
   * Wait via the injected scheduler, capped at the remaining budget.
   * Returns false when the consumer closed the iterator during the wait;
   * cancellation and budget expiry throw.
   */
  async #wait(ms: number): Promise<boolean> {
    const { maxDurationMs, scheduler } = this.#options;
    let delay = ms;
    if (maxDurationMs !== undefined) {
      const remaining = maxDurationMs - this.#elapsedMs();
      if (remaining <= 0) {
        throw new WatchRoundTimeoutError(this.#roundId, maxDurationMs, this.#lastView);
      }
      delay = Math.min(delay, remaining);
    }
    try {
      await Promise.race([scheduler.sleep(delay, this.#controller.signal), this.#aborted]);
    } catch (error) {
      const stop = this.#stopReason();
      if (stop === "closed") return false;
      if (stop !== null) throw stop;
      throw error;
    }
    this.#waitedMs += delay;
    return true;
  }
}
