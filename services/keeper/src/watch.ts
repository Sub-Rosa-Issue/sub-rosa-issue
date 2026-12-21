import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.keeper.src.watch");
// Watch-mode keeper — standalone entry. For a combined status-API + watch
// process, use `serve.ts` instead.
//
// Env:
//   ROUND_CONTRACT_ID   deployed Round contract id (C…)
//   KEEPER_SECRET       funded signer secret (S…)
//   RPC_URL             Soroban RPC (default testnet)
//   NETWORK_PASSPHRASE
//   WATCH_POLL_MS       poll interval (default 15000)
//   WATCH_ROUND_IDS     optional explicit list: "1,2,5" or "1-10"
//   WATCH_FROM          first round id when auto-discovering (default 1)
//   WATCH_MAX_ROUNDS    max rounds to probe (default 64)
//   KEEPER_OWNER        optional lease owner id (default: generated per run)
//   KEEPER_LEASE_MS     round lease duration (default 120000)
//   KEEPER_SHUTDOWN_TIMEOUT_MS  bound on draining the in-flight tick after
//                       SIGINT/SIGTERM before reporting it unfinished
//                       (default 30000)

import { Keypair } from "@stellar/stellar-sdk";
import { assertNoUrlCredentials, SubRosaClient } from "@sub-rosa/sdk";
import { quicknet } from "@sub-rosa/tlock";

import { KeeperCheckpointStore } from "./checkpoint.js";
import { createSettlementGuard } from "./settlement-guard.js";
import { generateLeaseOwner, KeeperStore, parseLeaseMs } from "./store.js";
import { KeeperQueue } from "./queue.js";
import { parseShutdownTimeoutMs, startWatchLoop } from "./watch-loop.js";

function reqEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
}

async function main() {
  const pollMs = Number(process.env.WATCH_POLL_MS ?? "15000");
  const contractId = reqEnv("ROUND_CONTRACT_ID");
  const rpcUrl = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
  assertNoUrlCredentials(rpcUrl, "RPC_URL");
  const networkPassphrase =
    process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
  const keeperSecret = reqEnv("KEEPER_SECRET");

  const sdk = new SubRosaClient({
    rpcUrl,
    networkPassphrase,
    contractId,
    secretKey: keeperSecret,
  });
  const drand = quicknet();
  const log = (m: string) => diagnostics.info("progress", `· ${m}`);

  const store = new KeeperStore();
  // Durable watch cursor. Refuses to start when the file on disk was recorded
  // for another network or contract id.
  const checkpoint = new KeeperCheckpointStore({ network: networkPassphrase, contractId });
  const settlementGuard = createSettlementGuard();
  const queue = new KeeperQueue(store, { contractId, network: networkPassphrase });

  diagnostics.info("sub-rosa-watch-mode-keeper", "Sub Rosa watch-mode keeper");
  diagnostics.info("contract", "· contract:", { "contractId_0": contractId });
  diagnostics.info("poll", "· poll:    ", { "pollMs_0": pollMs, "value2_1": "ms" });
  diagnostics.info("ctrl-c-to-stop", "· Ctrl+C to stop\n");

  const handle = startWatchLoop({
    sdk,
    drand,
    log,
    pollMs,
    contractId,
    network: networkPassphrase,
    store,
    queue,
    settlementGuard,
    checkpoint,
    owner: process.env.KEEPER_OWNER?.trim() || generateLeaseOwner(),
    leaseMs: parseLeaseMs(process.env.KEEPER_LEASE_MS),
    drainTimeoutMs: parseShutdownTimeoutMs(
      process.env.KEEPER_SHUTDOWN_TIMEOUT_MS,
    ),
  });
  // Duplicate SIGINT/SIGTERM join the same bounded drain; the listeners
  // are removed once the loop has exited.
  const disposeSignalHandlers = handle.installSignalHandlers({
    onSignal: (signal) =>
      diagnostics.info(
        "watch-signal-draining",
        `\nwatch: ${signal} — no new rounds will be claimed; draining in-flight tick`,
      ),
  });
  try {
    const report = await handle.done;
    diagnostics.info("watch-shutdown-report", "watch: shutdown report", {
      report: JSON.stringify(report),
    });
    if (report.timedOut) process.exitCode = 1;
  } finally {
    disposeSignalHandlers();
  }

  diagnostics.info("watch-stopped", "watch: stopped");
}

main().catch((err) => {
  diagnostics.error("watch-keeper-failed", "watch keeper failed:", { "err_0": normalizeError(err) });
  process.exit(1);
});
