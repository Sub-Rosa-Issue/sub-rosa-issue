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
//
// Read-only forecast mode (no KEEPER_SECRET required):
//   npm run forecast -- [--lookahead <seconds>] [--json]
//   or: node --import tsx src/run.ts --deadlines [--lookahead <seconds>] [--json]

import { assertNoUrlCredentials, SubRosaClient } from "@sub-rosa/sdk";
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
  buildDeadlineForecast,
  buildKeeperStatus,
  DEFAULT_DEADLINE_LOOKAHEAD_SECONDS,
  formatDeadlineForecast,
  formatDeadlineForecastJson,
} from "./status.js";
import { KeeperStore } from "./store.js";

const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
const DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

export interface DeadlineCliOptions {
  lookaheadSeconds: number;
  json: boolean;
}

function parseLookahead(raw: string | undefined, source: string): number {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`${source} must be a non-negative number of seconds, got ${JSON.stringify(raw)}`);
  }
  return seconds;
}

/**
 * Parse the read-only `--deadlines` / `forecast` mode. Returns null for the
 * normal keeper run so existing invocations are unchanged.
 */
export function parseDeadlineCliArgs(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): DeadlineCliOptions | null {
  const start = args.findIndex((arg) => arg === "--deadlines" || arg === "deadlines" || arg === "forecast");
  if (start === -1) return null;

  const envLookahead = env.KEEPER_DEADLINE_LOOKAHEAD_SECONDS?.trim();
  const options: DeadlineCliOptions = {
    lookaheadSeconds: envLookahead
      ? parseLookahead(envLookahead, "KEEPER_DEADLINE_LOOKAHEAD_SECONDS")
      : DEFAULT_DEADLINE_LOOKAHEAD_SECONDS,
    json: false,
  };

  for (let i = start + 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--lookahead") {
      options.lookaheadSeconds = parseLookahead(args[i + 1], "--lookahead");
      i += 1;
      continue;
    }
    if (arg.startsWith("--lookahead=")) {
      options.lookaheadSeconds = parseLookahead(arg.slice("--lookahead=".length), "--lookahead");
      continue;
    }
    throw new Error(`unknown argument for --deadlines: ${JSON.stringify(arg)}`);
  }

  return options;
}

async function runDeadlineForecast(options: DeadlineCliOptions): Promise<void> {
  const contractId = process.env.ROUND_CONTRACT_ID?.trim();
  if (!contractId) throw new Error("missing required env var ROUND_CONTRACT_ID");
  const rpcUrl = process.env.RPC_URL ?? DEFAULT_RPC_URL;
  assertNoUrlCredentials(rpcUrl, "RPC_URL");
  const networkPassphrase = process.env.NETWORK_PASSPHRASE ?? DEFAULT_NETWORK_PASSPHRASE;

  const reader = new SubRosaClient({
    rpcUrl,
    networkPassphrase,
    contractId,
  });
  const store = new KeeperStore();
  const status = await buildKeeperStatus({
    reader,
    drand: quicknet(),
    storeRounds: () => store.listRounds(),
    contractId,
    network: networkPassphrase,
  });
  const forecast = buildDeadlineForecast(status, {
    lookaheadSeconds: options.lookaheadSeconds,
  });

  const output = options.json
    ? formatDeadlineForecastJson(forecast)
    : formatDeadlineForecast(forecast);
  process.stdout.write(`${output}\n`);
}

async function main() {
  const deadlineOptions = parseDeadlineCliArgs(process.argv.slice(2));
  if (deadlineOptions) {
    await runDeadlineForecast(deadlineOptions);
    return;
  }

  const config = parseKeeperRunConfig();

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
    const summary = await buildKeeperDryRunSummary(
      reader,
      config.roundId,
      undefined,
      {
        checkpointPath,
        network: config.networkPassphrase,
        contractId: config.contractId,
        currentCheckpoint: readCheckpointFile(checkpointPath),
      },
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

  const result = await keepRound(
    {
      sdk,
      drand: quicknet(),
      log: (m) => diagnostics.info("progress-2", `· ${m}`),
      maxWaitSeconds: config.maxWaitSeconds,
      checkpoint,
    },
    config.roundId,
  );

  diagnostics.info("keeper-result", "\nkeeper result:", { "value1_0": JSON.stringify(result, bigintReplacer, 2) });
  if (result.finalStatus === "Open") {
    diagnostics.info("round-still-open-r-not-yet-published-re-run-later", "round still Open (R not yet published) — re-run later.");
  }
}

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

const isCli =
  typeof process !== "undefined" &&
  Boolean(
    process.argv[1] &&
      (process.argv[1].endsWith("run.ts") ||
        process.argv[1].endsWith("run.js") ||
        process.argv[1].endsWith("run")),
  );

if (isCli) {
  main().catch((err) => {
    diagnostics.error("keeper-failed", "keeper failed:", { "err_0": normalizeError(err) });
    process.exit(1);
  });
}
