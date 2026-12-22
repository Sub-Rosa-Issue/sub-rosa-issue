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

import type { SubRosaClient } from "@sub-rosa/sdk";
import type { DrandClient } from "@sub-rosa/tlock";
import { resolveTimeContext, systemTime, type PartialTimeContext, type Scheduler } from "@sub-rosa/time";

import {
  discoverRoundIds,
  parseRoundIdSpec,
  type KeeperDeps,
  type WatchTickResult,
  watchRound,
} from "./keeper.js";
import type { SettlementGuard } from "./settlement-guard.js";
import type { KeeperLogger } from "./keeper.js";
import { generateLeaseOwner, KeeperStore } from "./store.js";
import { KeeperQueue } from "./queue.js";
import type {
  KeeperStep,
  ResumableCheckpoint,
  TransactionHashVerifier,
} from "./checkpoint.js";
import type {
  RecordWatchAttemptInput,
  WatchAttemptOutcome,
  WatchAttemptStep,
  WatchDiagnosticHistory,
} from "./watch-diagnostics.js";

export interface RunWatchLoopParams {
  sdk: SubRosaClient;
  drand: DrandClient;
  log: KeeperLogger;
  pollMs: number;
  contractId: string;
  network: string;
  store: KeeperStore;
  settlementGuard: SettlementGuard;
  isStopping: () => boolean;
  /** Durable watch cursor. When omitted the loop still runs, just without a cursor. */
  checkpoint?: ResumableCheckpoint;
  /** Optional transaction-hash lookup used to confirm recorded cursor steps. */
  verifyTransaction?: TransactionHashVerifier;
  /** Injectable wall clock and scheduler. Default: systemTime. */
  time?: PartialTimeContext;
  queue?: KeeperQueue;
  shutdownTimeoutMs?: number;
  /** Lease owner recorded for rounds this loop claims. Default: generated. */
  owner?: string;
  /** Lease duration in ms. Default: {@link DEFAULT_LEASE_MS}. */
  leaseMs?: number;
  /**
   * Optional bounded diagnostic history. Recording is best-effort and never
   * changes queueing or retry behavior when omitted or unavailable.
   */
  diagnostics?: WatchDiagnosticHistory;
}

/**
 * Transport failures leave the round exactly as it was, so the lease stays
 * with its owner until it expires. A contract that answered and rejected the
 * step is definitive: the attempt cannot succeed, so the round goes back to
 * the queue for whoever picks it up next.
 */
const TRANSIENT_ERROR_MARKERS = [
  "timeout",
  "timed out",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "fetch failed",
  "socket hang up",
  "aborted",
];

const CONTRACT_ERROR_MARKERS = [
  "HostError",
  "Error(Contract",
  "Error(WasmVm",
  "ended with status",
];

export function isDefinitiveContractFailure(error: unknown): boolean {
  const normalized = normalizeError(error);
  if (normalized.retryable) return false;
  const message = normalized.message;
  if (TRANSIENT_ERROR_MARKERS.some((marker) => message.toLowerCase().includes(marker.toLowerCase()))) {
    return false;
  }
  return CONTRACT_ERROR_MARKERS.some((marker) => message.includes(marker));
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
 * Bounds in-flight round execution during shutdown by the given scheduler and timeout.
 */
async function waitForInFlight<T>(
  promise: Promise<T>,
  opts: {
    isStopping: () => boolean;
    scheduler: Scheduler;
    timeoutMs: number;
    roundId: bigint;
  },
): Promise<T> {
  const { isStopping, scheduler, timeoutMs, roundId } = opts;
  let done = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    const triggerTimeout = () => {
      scheduler.setTimeout(() => {
        if (!done) {
          reject(new Error(`Shutdown timeout (${timeoutMs}ms) waiting for round ${roundId}`));
        }
      }, timeoutMs);
    };

    if (isStopping()) {
      triggerTimeout();
      return;
    }

    const checkInterval = 25;
    let pollHandle: ReturnType<typeof scheduler.setTimeout> | undefined;

    const check = () => {
      if (done) return;
      if (isStopping()) {
        triggerTimeout();
        return;
      }
      pollHandle = scheduler.setTimeout(check, checkInterval);
    };

    pollHandle = scheduler.setTimeout(check, checkInterval);
  });

  return Promise.race([
    promise.finally(() => {
      done = true;
    }),
    timeoutPromise,
  ]);
}

export function validateStoredCheckpoint(
  rounds: { contractId?: string; network?: string; roundId?: string }[],
  config: { contractId: string; network: string },
): void {
  for (const r of rounds) {
    if (r.contractId && r.contractId !== config.contractId) {
      throw new Error(
        `checkpoint contract mismatch: stored contract ${r.contractId} does not match config contract ${config.contractId}`,
      );
    }
    if (r.network && r.network !== config.network) {
      throw new Error(
        `checkpoint network mismatch: stored network ${r.network} does not match config network ${config.network}`,
      );
    }
  }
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

function failureOutcome(error: unknown): WatchAttemptOutcome {
  const message = normalizeError(error).message;
  if (message.startsWith("Shutdown timeout")) return "shutdown_timeout";
  return isDefinitiveContractFailure(error)
    ? "definitive_failure"
    : "retryable_failure";
}

/**
 * Diagnostics are best-effort: an unavailable or throwing history must never
 * break queueing, leases, or retries.
 */
function recordAttemptSafe(
  diagnostics: WatchDiagnosticHistory | undefined,
  attempt: RecordWatchAttemptInput,
): void {
  if (!diagnostics) return;
  try {
    diagnostics.record(attempt);
  } catch {
    // Swallow: diagnostics are an observability side channel only.
  }
}

export async function runWatchLoop(params: RunWatchLoopParams): Promise<void> {
  const {
    sdk,
    drand,
    log,
    pollMs,
    contractId,
    network,
    store,
    settlementGuard,
    isStopping,
    checkpoint,
    verifyTransaction,
    time,
    owner: explicitOwner,
    leaseMs,
    diagnostics,
  } = params;

  // Load the checkpoint / stored rounds and validate before claiming work
  const storedRounds = store.listRounds();
  validateStoredCheckpoint(storedRounds, { contractId, network });

  const resolvedTime = resolveTimeContext(systemTime, time);
  const { clock, scheduler } = resolvedTime;
  const baseDeps: KeeperDeps = {
    sdk,
    drand,
    log,
    time: resolvedTime,
    checkpoint,
    settlementGuard,
  };
  const queue = params.queue ?? new KeeperQueue(store, { contractId, network });
  const owner = explicitOwner?.trim() || generateLeaseOwner();
  const shutdownTimeoutMs = params.shutdownTimeoutMs ?? 30000;

  const shouldStop = () => isStopping() || queue.isStopping();

  await resumeCheckpoint({ checkpoint, sdk, log, verifyTransaction });

  while (!shouldStop()) {
    const started = clock.nowMs();
    let discoveredIds: bigint[] = [];
    try {
      discoveredIds = await resolveRoundIds(sdk);
      for (const id of discoveredIds) {
        queue.enqueue(id, { contractId, network });
      }
    } catch (e) {
      log(`watch: failed to list/discover rounds: ${normalizeError(e).message}`);
    }

    queue.syncWithStore();

    if (queue.size() === 0 && queue.inFlightCount() === 0) {
      log("no active rounds found in queue — waiting");
    }

    const batchSize = queue.size();
    for (let i = 0; i < batchSize; i++) {
      if (shouldStop()) break;

      const storedRound = queue.claim();
      if (!storedRound) break;

      const roundId = BigInt(storedRound.roundId);
      // One watcher per round: whoever holds the lease reveals and settles,
      // everybody else skips the tick instead of submitting alongside it.
      const claim = store.claimRound(roundId, {
        owner,
        contractId,
        network,
        ...(leaseMs !== undefined ? { leaseMs } : {}),
      });
      if (!claim.claimed) {
        log(
          `[round ${roundId}] lease held by ${claim.lease.owner} until ` +
            `${clock.toISOString(claim.lease.expiresAtMs)} — skipping tick`,
        );
        queue.release(roundId);
        continue;
      }

      const attemptStartedMs = clock.nowMs();
      let step: WatchAttemptStep = "watch";
      const tickDeps: KeeperDeps = {
        ...baseDeps,
        onStep: (next: KeeperStep) => {
          step = next;
        },
      };

      try {
        const canSettleCheck = settlementGuard.canSettle(roundId);
        if (!canSettleCheck.allowed) {
          // Settlement already in-flight or terminal; close phase handled by guard
        }

        const tickPromise = watchRound(tickDeps, roundId);
        const tick = await waitForInFlight(tickPromise, {
          isStopping: shouldStop,
          scheduler,
          timeoutMs: shutdownTimeoutMs,
          roundId,
        });

        recordAttemptSafe(diagnostics, {
          roundId,
          step,
          timestamp: clock.toISOString(attemptStartedMs),
          durationMs: clock.nowMs() - attemptStartedMs,
          outcome: "success",
        });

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
          // Terminal success: the step is done, so the round goes back to the
          // queue instead of waiting out the lease.
          store.releaseLease(roundId, { owner, contractId, network });
        }

        if (active || acted) {
          log(
            `[round ${roundId}] ${summarizeTick(tick)}` +
              (acted ? " " + JSON.stringify(tick, bigintReplacer) : ""),
          );
        }
      } catch (e) {
        recordAttemptSafe(diagnostics, {
          roundId,
          step,
          timestamp: clock.toISOString(attemptStartedMs),
          durationMs: clock.nowMs() - attemptStartedMs,
          outcome: failureOutcome(e),
        });
        log(`[round ${roundId}] tick failed: ${normalizeError(e).message}`);
        settlementGuard.markRetryable(
          roundId,
          normalizeError(e).message,
        );
        const stored = store.getRound(roundId);
        queue.release(roundId, {
          retryCount: (stored?.retryCount ?? 0) + 1,
          lastError: normalizeError(e).message,
        });
        if (isDefinitiveContractFailure(e)) {
          store.releaseLease(roundId, { owner, contractId, network });
          log(`[round ${roundId}] lease released after definitive contract failure`);
        } else {
          log(
            `[round ${roundId}] lease kept until ` +
              `${clock.toISOString(claim.lease.expiresAtMs)} — ${normalizeError(e).message}`,
          );
        }
      }
    }

    if (shouldStop()) break;
    const elapsed = clock.nowMs() - started;
    const wait = Math.max(0, pollMs - elapsed);
    if (wait > 0) {
      const step = Math.min(wait, 250);
      let waited = 0;
      while (waited < wait && !shouldStop()) {
        const toSleep = Math.min(step, wait - waited);
        await scheduler.sleep(toSleep);
        waited += toSleep;
      }
    }
  }
}
