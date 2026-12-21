import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
// Shared watch loop. Keeps in-flight rounds moving through
// void-if-stale → keep → close, persisting status into the KeeperStore and
// emitting lightweight logs. Independent of how the loop is started
// (one-shot CLI `watch.ts`, or combined with the status HTTP API in `serve.ts`).
//
// The keeper process can run the status API *and* the watch loop in the same
// process: both read from the same on-chain source and the same persisted
// store. The status API never writes state; only the watch loop advances
// rounds on-chain.
//
// Graceful shutdown (#746): the first shutdown request — a signal, an
// AbortSignal, the legacy `isStopping` flag, or `handle.shutdown()` — stops
// the loop from claiming/scheduling new rounds and drains the in-flight tick
// for at most `drainTimeoutMs`. A tick that finishes inside the drain is
// recorded exactly as usual (queue completion, lease release on terminal
// success, checkpoint steps recorded by the keeper phases themselves). A
// tick that outlives the drain is reported as unfinished and is *not*
// marked complete: its queue entry is released back to `queued` with a
// shutdown-timeout error, its lease is kept until expiry (the hung job may
// still land on-chain, so no other watcher may race it), and no checkpoint
// step is recorded for work that was not observed to complete. Repeated
// shutdown requests return the same promise/report, and signal listeners
// and timers are removed when shutdown settles or the loop exits.

import type { SubRosaClient } from "@sub-rosa/sdk";
import type { DrandClient } from "@sub-rosa/tlock";
import {
  resolveTimeContext,
  systemTime,
  type Clock,
  type PartialTimeContext,
  type Scheduler,
  type TimerHandle,
} from "@sub-rosa/time";

import {
  discoverRoundIds,
  parseRoundIdSpec,
  type KeeperDeps,
  type WatchTickResult,
  watchRound,
} from "./keeper.js";
import type { SettlementGuard } from "./settlement-guard.js";
import type { KeeperLogger } from "./keeper.js";
import { KeeperQueue } from "./queue.js";
import { generateLeaseOwner, KeeperStore, type WatchedRound } from "./store.js";
import type {
  ResumableCheckpoint,
  TransactionHashVerifier,
} from "./checkpoint.js";

/** Default bound on draining in-flight work after a shutdown request. */
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 30_000;

/** How often the loop re-checks the legacy `isStopping` flag mid-tick. */
const STOP_POLL_MS = 25;

export interface ShutdownOptions {
  /** Signal that requested shutdown, e.g. "SIGINT" / "SIGTERM" / "abort". */
  signal?: string;
  /** Free-form reason when no signal was involved, e.g. "isStopping". */
  reason?: string;
  /**
   * Bound on waiting for in-flight work, in ms. Only the first shutdown
   * request's value takes effect; later requests join the same shutdown.
   */
  drainTimeoutMs?: number;
}

export interface ShutdownReport {
  /** Signal that started shutdown, or null for programmatic requests. */
  signal: string | null;
  reason: string;
  /** Job/round ids that finished after shutdown started (drained). */
  completed: string[];
  /** Job/round ids that failed after shutdown started. */
  failed: string[];
  /**
   * Work not completed by this process: in-flight jobs that outlived the
   * drain plus, for the watch loop, rounds still queued for a later run.
   * Nothing listed here was marked complete.
   */
  unfinished: string[];
  /** True when the drain bound elapsed with work still in flight. */
  timedOut: boolean;
  drainTimeoutMs: number;
  startedAt: string;
  finishedAt: string;
}

/** Watch-loop shutdown report; ids are round ids (plus phase labels). */
export type WatchLoopShutdownReport = ShutdownReport;

export class ShutdownTimeoutError extends Error {
  readonly jobId: string;
  readonly drainTimeoutMs: number;
  constructor(jobId: string, drainTimeoutMs: number) {
    super(
      `Shutdown timeout: ${jobId} did not finish within the ` +
        `${drainTimeoutMs}ms drain bound`,
    );
    this.name = "ShutdownTimeoutError";
    this.jobId = jobId;
    this.drainTimeoutMs = drainTimeoutMs;
  }
}

function validateDrainTimeoutMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `drainTimeoutMs must be a finite number >= 0, got ${value}`,
    );
  }
  return value;
}

/** Parse `KEEPER_SHUTDOWN_TIMEOUT_MS`; empty/absent means "use the default". */
export function parseShutdownTimeoutMs(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `KEEPER_SHUTDOWN_TIMEOUT_MS must be a number >= 0, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** Minimal event-target surface `installSignalHandlers` needs. */
export interface SignalTarget {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(event: string, listener: (...args: any[]) => void): unknown;
}

export interface InstallSignalHandlersOptions {
  /** Defaults to `process`. Tests inject a fake emitter. */
  target?: SignalTarget;
  /** Defaults to ["SIGINT", "SIGTERM"]. */
  signals?: readonly string[];
  /** Called for every signal received, including duplicates. */
  onSignal?: (signal: string) => void;
}

export interface GracefulShutdownController {
  isStopping(): boolean;
  /**
   * Start (or join) shutdown. Idempotent: every call returns the same
   * promise and the same report; the first request's signal/options win.
   */
  shutdown(options?: ShutdownOptions | string): Promise<ShutdownReport>;
  /** The in-flight shutdown promise, once shutdown has been requested. */
  readonly pendingShutdown: Promise<ShutdownReport> | undefined;
  /** Resolves with the first shutdown request's options. */
  whenStopping(): Promise<ShutdownOptions>;
  /**
   * Register an already-started job so shutdown drains it (bounded).
   * The returned promise mirrors the job; a job that outlives the drain
   * keeps running detached and its late outcome never rewrites the report.
   */
  track<T>(id: string, job: Promise<T>): Promise<T>;
  /**
   * Wire SIGINT/SIGTERM (or `signals`) to `shutdown()`. Duplicate signals
   * join the same shutdown instead of starting another. Returns an
   * idempotent dispose function that removes exactly these listeners.
   */
  installSignalHandlers(options?: InstallSignalHandlersOptions): () => void;
  /** Remove every signal listener installed through this controller. */
  dispose(): void;
}

export interface GracefulShutdownOptions {
  drainTimeoutMs?: number;
  scheduler?: Scheduler;
  clock?: Clock;
  log?: KeeperLogger;
  /** Runs once, synchronously, when shutdown starts (stop claiming, wake). */
  onShutdownStart?: (options: ShutdownOptions) => void;
}

export function createGracefulShutdown(
  options: GracefulShutdownOptions = {},
): GracefulShutdownController {
  const scheduler = options.scheduler ?? systemTime.scheduler;
  const clock = options.clock ?? systemTime.clock;
  const defaultDrainTimeoutMs = validateDrainTimeoutMs(
    options.drainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
  );

  const active = new Set<string>();
  const drainedCompleted: string[] = [];
  const drainedFailed: string[] = [];
  const disposers = new Set<() => void>();

  let stopping = false;
  let shutdownPromise: Promise<ShutdownReport> | undefined;
  let resolveReport: ((report: ShutdownReport) => void) | undefined;
  let drainTimer: TimerHandle | undefined;
  let request: Required<Pick<ShutdownOptions, "drainTimeoutMs">> &
    ShutdownOptions = { drainTimeoutMs: defaultDrainTimeoutMs };
  let startedAt = "";

  let resolveWhenStopping: (options: ShutdownOptions) => void = () => {};
  const whenStoppingPromise = new Promise<ShutdownOptions>((resolve) => {
    resolveWhenStopping = resolve;
  });

  function finish(timedOut: boolean): void {
    if (drainTimer !== undefined) {
      scheduler.clear(drainTimer);
      drainTimer = undefined;
    }
    const report: ShutdownReport = {
      signal: request.signal ?? null,
      reason: request.reason ?? request.signal ?? "shutdown",
      completed: [...drainedCompleted],
      failed: [...drainedFailed],
      unfinished: [...active],
      timedOut,
      drainTimeoutMs: request.drainTimeoutMs,
      startedAt,
      finishedAt: clock.toISOString(),
    };
    resolveReport?.(report);
  }

  function maybeFinish(): void {
    if (stopping && active.size === 0 && shutdownPromise) finish(false);
  }

  const controller: GracefulShutdownController = {
    isStopping: () => stopping,

    get pendingShutdown() {
      return shutdownPromise;
    },

    whenStopping: () => whenStoppingPromise,

    shutdown(input) {
      if (shutdownPromise) return shutdownPromise;
      const opts: ShutdownOptions =
        typeof input === "string" ? { signal: input } : (input ?? {});
      request = {
        ...opts,
        drainTimeoutMs: validateDrainTimeoutMs(
          opts.drainTimeoutMs ?? defaultDrainTimeoutMs,
        ),
      };
      stopping = true;
      startedAt = clock.toISOString();
      shutdownPromise = new Promise<ShutdownReport>((resolve) => {
        resolveReport = resolve;
      });
      resolveWhenStopping({ ...request });
      try {
        options.onShutdownStart?.({ ...request });
      } catch (e) {
        options.log?.(
          `shutdown: onShutdownStart failed: ${normalizeError(e).message}`,
        );
      }
      if (active.size === 0) {
        finish(false);
      } else {
        drainTimer = scheduler.setTimeout(
          () => finish(true),
          request.drainTimeoutMs,
        );
      }
      return shutdownPromise;
    },

    track<T>(id: string, job: Promise<T>): Promise<T> {
      if (active.has(id)) {
        throw new Error(`shutdown: job ${JSON.stringify(id)} already tracked`);
      }
      active.add(id);
      // Observe settlement for the report without swallowing the outcome
      // for the caller, and without an unhandled rejection if the job is
      // abandoned after the drain bound and later fails.
      job.then(
        () => {
          active.delete(id);
          if (stopping) drainedCompleted.push(id);
          maybeFinish();
        },
        () => {
          active.delete(id);
          if (stopping) drainedFailed.push(id);
          maybeFinish();
        },
      );
      return job;
    },

    installSignalHandlers(installOptions = {}) {
      const target =
        installOptions.target ?? (process as unknown as SignalTarget);
      const signals = installOptions.signals ?? ["SIGINT", "SIGTERM"];
      const listeners = signals.map((signal) => {
        const listener = () => {
          installOptions.onSignal?.(signal);
          void controller.shutdown({ signal });
        };
        target.on(signal, listener);
        return { signal, listener };
      });
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        disposers.delete(dispose);
        for (const { signal, listener } of listeners) {
          target.off(signal, listener);
        }
      };
      disposers.add(dispose);
      return dispose;
    },

    dispose() {
      for (const dispose of [...disposers]) dispose();
    },
  };

  return controller;
}

export interface RunWatchLoopParams {
  sdk: SubRosaClient;
  drand: DrandClient;
  log: KeeperLogger;
  pollMs: number;
  contractId: string;
  network: string;
  store: KeeperStore;
  settlementGuard: SettlementGuard;
  /**
   * Legacy stop flag (watch.ts/serve.ts). Polled between rounds, during
   * the poll sleep, and while a tick is in flight; flipping it starts the
   * same bounded drain as `handle.shutdown()`.
   */
  isStopping?: () => boolean;
  /** Aborting starts the same bounded drain; the listener is removed on exit. */
  signal?: AbortSignal;
  /** Durable watch cursor. When omitted the loop still runs, just without a cursor. */
  checkpoint?: ResumableCheckpoint;
  /** Optional transaction-hash lookup used to confirm recorded cursor steps. */
  verifyTransaction?: TransactionHashVerifier;
  /** Injectable wall clock and scheduler. Default: systemTime. */
  time?: PartialTimeContext;
  queue?: KeeperQueue;
  /** Lease owner id for this process. Default: generated per run. */
  owner?: string;
  /** Round lease duration in ms. Default: the store's DEFAULT_LEASE_MS. */
  leaseMs?: number;
  /** Bound on draining the in-flight tick after shutdown starts. */
  drainTimeoutMs?: number;
  /** Legacy alias for `drainTimeoutMs` (`drainTimeoutMs` wins). */
  shutdownTimeoutMs?: number;
}

export interface WatchLoopHandle {
  /** Resolves with the shutdown report once the loop has exited. */
  readonly done: Promise<WatchLoopShutdownReport>;
  isStopping(): boolean;
  /** Idempotent: duplicate calls/signals join the same bounded drain. */
  shutdown(
    options?: ShutdownOptions | string,
  ): Promise<WatchLoopShutdownReport>;
  installSignalHandlers(options?: InstallSignalHandlersOptions): () => void;
}

const bigintReplacer = (_k: string, v: unknown): unknown =>
  typeof v === "bigint" ? v.toString() : v;

function summarizeTick(t: WatchTickResult): string {
  const parts: string[] = [t.finalStatus];
  if (t.void?.voided) parts.push("voided");
  if (t.keep?.openedReveal) parts.push("opened");
  if (t.keep?.revealed.length) parts.push(`revealed×${t.keep.revealed.length}`);
  if (t.close?.cleared) parts.push("cleared");
  if (t.close?.settled) parts.push("settled");
  return parts.join(", ");
}

async function resolveRoundIds(reader: SubRosaClient): Promise<bigint[]> {
  const spec = process.env.WATCH_ROUND_IDS?.trim();
  if (spec) return parseRoundIdSpec(spec);
  const single = process.env.ROUND_ID?.trim();
  if (single) return [BigInt(single)];
  return discoverRoundIds(reader, {
    from: BigInt(process.env.WATCH_FROM ?? "1"),
    maxProbe: Number(process.env.WATCH_MAX_ROUNDS ?? "64"),
  });
}

/**
 * Startup gate for the persisted queue: rounds recorded for another
 * contract/network must not be replayed by this process. Rounds recorded
 * without a binding (legacy rows) are allowed.
 */
export function validateStoredCheckpoint(
  rounds: readonly WatchedRound[],
  config: { contractId: string; network: string },
): void {
  for (const round of rounds) {
    if (round.contractId && round.contractId !== config.contractId) {
      throw new Error(
        `refusing to start: stored round ${round.roundId} contractId ` +
          `${JSON.stringify(round.contractId)} does not match process config ` +
          `${JSON.stringify(config.contractId)}`,
      );
    }
    if (round.network && round.network !== config.network) {
      throw new Error(
        `refusing to start: stored round ${round.roundId} network ` +
          `${JSON.stringify(round.network)} does not match process config ` +
          `${JSON.stringify(config.network)}`,
      );
    }
  }
}

/**
 * True when the contract itself answered and rejected the call, so a retry
 * cannot succeed and the round lease may be handed back. Transport failures
 * and unclassifiable errors are retryable: the lease is kept.
 */
export function isDefinitiveContractFailure(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const message = e.message;
  return (
    /Error\(Contract, #\d+\)/.test(message) ||
    /\bRoundNotFound\b/.test(message) ||
    /ended with status FAILED\b/.test(message)
  );
}

export interface ResumeCheckpointParams {
  checkpoint?: ResumableCheckpoint;
  sdk: Pick<SubRosaClient, "getRound">;
  log: KeeperLogger;
  verifyTransaction?: TransactionHashVerifier;
}

/**
 * Startup resume gate for the watch cursor.
 *
 * 1. Re-check every recorded transaction hash. A hash that is not `confirmed`
 *    is rolled back so the step is retried.
 * 2. Reconcile the remaining (hashless) cursor entries against the on-chain
 *    status. If the chain cannot prove a step happened, drop it rather than
 *    stranding the round.
 */
export async function resumeCheckpoint(
  params: ResumeCheckpointParams,
): Promise<void> {
  const { checkpoint, sdk, log, verifyTransaction } = params;
  if (!checkpoint) return;

  for (const verification of await checkpoint.verifyHashes(verifyTransaction)) {
    log(
      `checkpoint ${verification.retained ? "confirmed" : "rolled back"} ` +
        `${verification.step} for round ${verification.roundId} ` +
        `(tx ${verification.transactionHash}: ${verification.status})`,
    );
  }

  for (const roundId of checkpoint.listRoundIds()) {
    let status: string;
    try {
      status = (await sdk.getRound(roundId)).status.tag;
    } catch (e) {
      // An unreadable round is not proof of anything — keep the cursor and retry
      // reconciliation on the next tick.
      log(
        `checkpoint: could not read round ${roundId} to reconcile: ${normalizeError(e).message}`,
      );
      continue;
    }
    const dropped = checkpoint.reconcile(roundId, status);
    if (dropped.length > 0) {
      log(
        `checkpoint: round ${roundId} is ${status}; retrying ${dropped.join(", ")}`,
      );
    }
  }
}

export function startWatchLoop(params: RunWatchLoopParams): WatchLoopHandle {
  const {
    sdk,
    drand,
    log,
    pollMs,
    contractId,
    network,
    store,
    settlementGuard,
    checkpoint,
    verifyTransaction,
    time,
  } = params;
  const owner = params.owner?.trim() || generateLeaseOwner();
  const leaseMs = params.leaseMs;
  const drainTimeoutMs = validateDrainTimeoutMs(
    params.drainTimeoutMs ??
      params.shutdownTimeoutMs ??
      DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
  );
  const queue =
    params.queue ?? new KeeperQueue(store, { contractId, network });

  const resolvedTime = resolveTimeContext(systemTime, time);
  const { clock, scheduler } = resolvedTime;
  // `settlementGuard` is passed through for keeper phases that consult it;
  // the loop also records terminal/retryable outcomes on the guard itself.
  const deps = {
    sdk,
    drand,
    log,
    time: resolvedTime,
    checkpoint,
    settlementGuard,
  } as KeeperDeps;

  // Aborted when shutdown starts so an idle poll sleep wakes immediately
  // instead of waiting out the poll interval.
  const wake = new AbortController();

  const controller = createGracefulShutdown({
    drainTimeoutMs,
    scheduler,
    clock,
    log,
    onShutdownStart: (request) => {
      // Stop scheduling new work first, then wake the idle sleep.
      queue.stop();
      wake.abort();
      log(
        `watch: shutdown requested (${request.signal ?? request.reason ?? "shutdown"})` +
          ` — no new rounds will be claimed; draining in-flight work for up to ${drainTimeoutMs}ms`,
      );
    },
  });

  const externalStopping = (): boolean =>
    controller.isStopping() ||
    (params.isStopping?.() ?? false) ||
    (params.signal?.aborted ?? false);

  function initiateShutdown(options: ShutdownOptions): void {
    if (!controller.isStopping()) void controller.shutdown(options);
  }

  const onAbort = () =>
    initiateShutdown({ signal: "abort", reason: "abort-signal" });
  if (params.signal) {
    if (params.signal.aborted) onAbort();
    else params.signal.addEventListener("abort", onAbort, { once: true });
  }

  // Phase labels (discovery / checkpoint resume) that outlived the drain.
  const unfinishedPhases: string[] = [];
  let phaseTimedOut = false;

  /**
   * Await `job`, but once shutdown starts only wait out the drain bound.
   * On timeout the job keeps running detached (its late outcome is
   * observed-and-discarded, never recorded as complete) and this throws
   * ShutdownTimeoutError. Polling the legacy flag here is what lets a
   * flipped `isStopping` bound a hung tick.
   */
  async function waitBounded<T>(rawJob: Promise<T>, jobId: string): Promise<T> {
    // Tracked so the controller's drain bound covers phases (discovery,
    // checkpoint resume) as well as round ticks.
    const job = controller.track(jobId, rawJob);
    job.catch(() => {});
    let settled = false;
    job.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // Timer-callback polling (not sleep promises) so a fake scheduler
    // advancing past the poll instant starts the drain synchronously,
    // before the next advance can skip past the drain deadline.
    let pollTimer: TimerHandle | undefined;
    const poll = () => {
      pollTimer = undefined;
      if (settled || controller.isStopping()) return;
      if (externalStopping()) {
        initiateShutdown({ reason: "isStopping" });
        return;
      }
      pollTimer = scheduler.setTimeout(poll, STOP_POLL_MS);
    };
    poll();

    try {
      return await Promise.race([
        job,
        controller.whenStopping().then(async () => {
          await controller.shutdown();
          if (!settled) throw new ShutdownTimeoutError(jobId, drainTimeoutMs);
          return job;
        }),
      ]);
    } finally {
      if (pollTimer !== undefined) scheduler.clear(pollTimer);
    }
  }

  async function loop(): Promise<WatchLoopShutdownReport> {
    try {
      // Load the checkpoint / stored rounds and validate before claiming work
      validateStoredCheckpoint(store.listRounds(), { contractId, network });

      try {
        await waitBounded(
          resumeCheckpoint({ checkpoint, sdk, log, verifyTransaction }),
          "checkpoint-resume",
        );
      } catch (e) {
        if (e instanceof ShutdownTimeoutError) {
          phaseTimedOut = true;
          unfinishedPhases.push("checkpoint-resume");
          log(`watch: ${e.message}; checkpoint left as recorded`);
        } else {
          throw e;
        }
      }

      while (!externalStopping()) {
        const started = clock.nowMs();
        let discoveredIds: bigint[] = [];
        try {
          discoveredIds = await waitBounded(
            resolveRoundIds(sdk),
            "discovery",
          );
          for (const id of discoveredIds) {
            queue.enqueue(id, { contractId, network });
          }
        } catch (e) {
          if (e instanceof ShutdownTimeoutError) {
            phaseTimedOut = true;
            unfinishedPhases.push("discovery");
            log(`watch: ${e.message}`);
            break;
          }
          log(
            `watch: failed to list/discover rounds: ${normalizeError(e).message}`,
          );
        }

        if (externalStopping()) {
          initiateShutdown({ reason: "isStopping" });
          break;
        }

        queue.syncWithStore();

        if (queue.size() === 0 && queue.inFlightCount() === 0) {
          log("no active rounds found in queue — waiting");
        }

        // Rounds whose lease is held elsewhere stay in-flight for the rest
        // of this batch (so they are not re-claimed ahead of other rounds)
        // and are handed back to the queue when the batch ends.
        const leaseBlocked: bigint[] = [];
        const batchSize = queue.size();
        for (let i = 0; i < batchSize; i++) {
          if (externalStopping()) {
            initiateShutdown({ reason: "isStopping" });
            break;
          }

          const storedRound = queue.claim();
          if (!storedRound) break;

          const roundId = BigInt(storedRound.roundId);
          const claim = store.claimRound(roundId, {
            owner,
            contractId,
            network,
            ...(leaseMs !== undefined ? { leaseMs } : {}),
          });
          if (!claim.claimed) {
            log(
              `[round ${roundId}] lease held by ${claim.lease.owner} until ` +
                `${clock.toISOString(claim.lease.expiresAtMs)} — skipping`,
            );
            leaseBlocked.push(roundId);
            continue;
          }

          try {
            const tick = await waitBounded(
              watchRound(deps, roundId),
              roundId.toString(),
            );

            const active =
              tick.finalStatus !== "Settled" && tick.finalStatus !== "Voided";
            const acted =
              tick.void?.voided ||
              tick.keep?.openedReveal ||
              (tick.keep?.revealed.length ?? 0) > 0 ||
              tick.close?.cleared ||
              tick.close?.settled;

            if (tick.close?.settled) {
              settlementGuard.markTerminal(roundId, "settled on-chain");
            } else if (tick.close?.voided || tick.finalStatus === "Voided") {
              settlementGuard.markTerminal(roundId, "voided on-chain");
            }

            queue.complete(roundId, {
              lastStatus: tick.finalStatus,
              retryCount: 0,
              lastError: undefined,
              lastAction: acted ? summarizeTick(tick) : storedRound.lastAction,
            });

            if (!active) {
              // Terminal success: the step is done, so the round goes back
              // instead of waiting out the lease.
              store.releaseLease(roundId, { owner, contractId, network });
            }

            if (active || acted) {
              log(
                `[round ${roundId}] ${summarizeTick(tick)}` +
                  (acted ? " " + JSON.stringify(tick, bigintReplacer) : ""),
              );
            }
          } catch (e) {
            // Includes ShutdownTimeoutError: the tick is unfinished, so it
            // is released for a later run — never completed, and no
            // checkpoint step is recorded here for unobserved work.
            log(`[round ${roundId}] tick failed: ${normalizeError(e).message}`);
            settlementGuard.markRetryable(roundId, normalizeError(e).message);
            const stored = store.getRound(roundId);
            queue.release(roundId, {
              retryCount: (stored?.retryCount ?? 0) + 1,
              lastError: normalizeError(e).message,
            });
            if (isDefinitiveContractFailure(e)) {
              store.releaseLease(roundId, { owner, contractId, network });
              log(
                `[round ${roundId}] lease released after definitive contract failure`,
              );
            } else {
              log(
                `[round ${roundId}] lease kept until ` +
                  `${clock.toISOString(claim.lease.expiresAtMs)} — ${normalizeError(e).message}`,
              );
            }
          }
        }
        for (const roundId of leaseBlocked) queue.release(roundId);

        if (externalStopping()) {
          initiateShutdown({ reason: "isStopping" });
          break;
        }
        const elapsed = clock.nowMs() - started;
        const wait = Math.max(0, pollMs - elapsed);
        if (wait > 0) {
          const step = Math.min(wait, 250);
          let waited = 0;
          while (waited < wait && !externalStopping()) {
            const toSleep = Math.min(step, wait - waited);
            try {
              await scheduler.sleep(toSleep, wake.signal);
            } catch {
              break; // shutdown woke the idle sleep
            }
            waited += toSleep;
          }
        }
      }

      initiateShutdown({ reason: "isStopping" });
      const report = await controller.shutdown();
      const unfinished = new Set<string>([
        ...report.unfinished,
        ...unfinishedPhases,
        ...queue.getInFlightRounds().map((r) => r.roundId),
        ...queue.getQueuedRounds().map((r) => r.roundId),
      ]);
      for (const id of report.completed) unfinished.delete(id);
      const phaseLabels = new Set(["discovery", "checkpoint-resume"]);
      const finalReport: WatchLoopShutdownReport = {
        ...report,
        // Phase labels are drain bookkeeping, not completed rounds.
        completed: report.completed.filter((id) => !phaseLabels.has(id)),
        failed: report.failed.filter((id) => !phaseLabels.has(id)),
        unfinished: [...unfinished],
        timedOut: report.timedOut || phaseTimedOut,
        finishedAt: clock.toISOString(),
      };
      log(`watch: shutdown report ${JSON.stringify(finalReport)}`);
      return finalReport;
    } finally {
      params.signal?.removeEventListener("abort", onAbort);
      controller.dispose();
    }
  }

  const done = loop();
  // Callers that only use handle.shutdown() should not trigger an
  // unhandled rejection from `done` before they await it.
  done.catch(() => {});

  return {
    done,
    isStopping: externalStopping,
    shutdown: (options) => {
      initiateShutdown(
        typeof options === "string" ? { signal: options } : (options ?? {}),
      );
      // Same promise on every call: duplicate shutdowns truly join.
      return done;
    },
    installSignalHandlers: (installOptions) =>
      controller.installSignalHandlers(installOptions),
  };
}

/**
 * Run the watch loop until shutdown is requested (signal flag, AbortSignal)
 * and resolve with the shutdown report. Use `startWatchLoop` when the
 * caller needs to request shutdown programmatically or install handlers.
 */
export async function runWatchLoop(
  params: RunWatchLoopParams,
): Promise<WatchLoopShutdownReport> {
  return startWatchLoop(params).done;
}
