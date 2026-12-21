import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.keeper.src.run");
// Keeper CLI entry. Runs one full pass over a round (wait for R → open → reveal
// all) and prints the result. Re-running is safe: completed work is skipped.
//
// Env:
//   ROUND_CONTRACT_ID      deployed Round contract id (C…)
//   ROUND_ID               round to keep (default 1)
//   KEEPER_DRY_RUN         true prints a read-only preflight summary and exits
//   KEEPER_SECRET          funded signer secret (S…); not required for dry-run
//   MAX_WAIT_SECONDS       how long to wait for round R (default 0)
//   RPC_URL                default https://soroban-testnet.stellar.org
//   NETWORK_PASSPHRASE     default testnet
//   KEEPER_CHECKPOINT_PATH default .keeper-checkpoint.json
//   KEEPER_SHUTDOWN_TIMEOUT_MS bound on draining the in-flight pass after
//                       SIGINT/SIGTERM before reporting it unfinished and
//                       exiting 130/143 (default 30000). The checkpoint is
//                       only advanced by steps observed to complete, so an
//                       unfinished pass is safe to re-run.

import { SubRosaClient } from "@sub-rosa/sdk";
import { quicknet } from "@sub-rosa/tlock";

import {
  DEFAULT_CHECKPOINT_PATH,
  KeeperCheckpointStore,
  readCheckpointFile,
} from "./checkpoint.js";
import {
  buildKeeperDryRunSummary,
  parseKeeperRunConfig,
} from "./dry-run.js";
import { keepRound } from "./keeper.js";
import {
  createGracefulShutdown,
  parseShutdownTimeoutMs,
  type GracefulShutdownController,
} from "./watch-loop.js";

/**
 * Run one tracked job under the shutdown controller. On SIGINT/SIGTERM the
 * job gets the bounded drain to finish; if it does not, the unfinished
 * work is reported (never marked complete) and the process exits with the
 * conventional 128+signal code instead of hanging on the detached job.
 */
async function runTracked<T>(
  controller: GracefulShutdownController,
  id: string,
  job: Promise<T>,
): Promise<T> {
  const tracked = controller.track(id, job);
  tracked.catch(() => {});
  const outcome = await Promise.race([
    tracked.then((value) => ({ kind: "result" as const, value })),
    controller.whenStopping().then(async () => ({
      kind: "shutdown" as const,
      report: await controller.shutdown(),
    })),
  ]);
  if (outcome.kind === "result") return outcome.value;
  const { report } = outcome;
  diagnostics.info("keeper-shutdown-report", "keeper: shutdown report", {
    report: JSON.stringify(report),
  });
  if (report.unfinished.length > 0 || report.timedOut) {
    process.exit(report.signal === "SIGTERM" ? 143 : 130);
  }
  // Drained inside the bound: surface the job's own result/error.
  return tracked;
}

async function main() {
  const config = parseKeeperRunConfig();
  const shutdown = createGracefulShutdown({
    drainTimeoutMs: parseShutdownTimeoutMs(
      process.env.KEEPER_SHUTDOWN_TIMEOUT_MS,
    ),
    log: (m) => diagnostics.info("keeper-shutdown", m),
  });
  // Duplicate signals join the same bounded drain instead of restarting it.
  const disposeSignalHandlers = shutdown.installSignalHandlers({
    onSignal: (signal) =>
      diagnostics.info(
        "keeper-signal-draining",
        `\nkeeper: ${signal} — draining in-flight work`,
      ),
  });
  try {
    await run(config, shutdown);
  } finally {
    disposeSignalHandlers();
  }
}

async function run(
  config: ReturnType<typeof parseKeeperRunConfig>,
  shutdown: GracefulShutdownController,
) {

  if (config.dryRun) {
    const reader = new SubRosaClient({
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
      contractId: config.contractId,
    });
    // Dry run reads the checkpoint for context but never writes it and never
    // builds a transaction.
    const checkpointPath =
      process.env.KEEPER_CHECKPOINT_PATH ?? DEFAULT_CHECKPOINT_PATH;
    const summary = await runTracked(
      shutdown,
      "dry-run",
      buildKeeperDryRunSummary(reader, config.roundId, undefined, {
        checkpointPath,
        network: config.networkPassphrase,
        contractId: config.contractId,
        currentCheckpoint: readCheckpointFile(checkpointPath),
      }),
    );
    diagnostics.info("keeper-dry-run-summary", "keeper dry-run summary:");
    diagnostics.info("progress", JSON.stringify(summary, bigintReplacer, 2));
    if (summary.checkpoint.mismatch) {
      diagnostics.warn(
        "keeper-dry-run-checkpoint-mismatch",
        `dry-run: a live keeper would refuse to start — checkpoint ${summary.checkpoint.mismatch} does not match this process config.`,
      );
    }
    return;
  }

  const sdk = new SubRosaClient({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    contractId: config.contractId,
    secretKey: config.keeperSecret!,
  });

  // Throws KeeperCheckpointMismatchError when the on-disk cursor was recorded
  // for another network or contract — better to stop than to replay it.
  const checkpoint = new KeeperCheckpointStore({
    network: config.networkPassphrase,
    contractId: config.contractId,
  });

  const result = await runTracked(
    shutdown,
    `round:${config.roundId}`,
    keepRound(
      {
        sdk,
        drand: quicknet(),
        log: (m) => diagnostics.info("progress-2", `· ${m}`),
        maxWaitSeconds: config.maxWaitSeconds,
        checkpoint,
      },
      config.roundId,
    ),
  );

  diagnostics.info("keeper-result", "\nkeeper result:", { "value1_0": JSON.stringify(result, bigintReplacer, 2) });
  if (result.finalStatus === "Open") {
    diagnostics.info("round-still-open-r-not-yet-published-re-run-later", "round still Open (R not yet published) — re-run later.");
  }
}

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

main().catch((err) => {
  diagnostics.error("keeper-failed", "keeper failed:", { "err_0": normalizeError(err) });
  process.exit(1);
});
