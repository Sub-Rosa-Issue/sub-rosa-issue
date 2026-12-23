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

import { Keypair } from "@stellar/stellar-sdk";
import { assertNoUrlCredentials, SubRosaClient } from "@sub-rosa/sdk";
import { quicknet } from "@sub-rosa/tlock";
import {
  DEFAULT_CHECKPOINT_PATH,
  formatCheckpointDiagnostics,
  loadKeeperCheckpoint,
  type KeeperCheckpoint,
} from "./checkpoint.js";

import { KeeperCheckpointStore } from "./checkpoint.js";
import { createSettlementGuard } from "./settlement-guard.js";
import { KeeperStore } from "./store.js";
import { KeeperQueue } from "./queue.js";
import { runWatchLoop } from "./watch-loop.js";

function reqEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const bigintReplacer = (_k: string, v: unknown) =>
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

async function resolveRoundIds(
  reader: SubRosaClient,
  checkpoint?: KeeperCheckpoint,
): Promise<bigint[]> {
  const spec = process.env.WATCH_ROUND_IDS?.trim();
  if (spec) return parseRoundIdSpec(spec);
  const single = process.env.ROUND_ID?.trim();
  if (single) return [BigInt(single)];
  return discoverRoundIds(reader, {
    from: BigInt(process.env.WATCH_FROM ?? checkpoint?.nextRoundId ?? "1"),
    maxProbe: Number(process.env.WATCH_MAX_ROUNDS ?? "64"),
  });
}

async function main() {
  const pollMs = Number(process.env.WATCH_POLL_MS ?? "15000");
  const checkpointPath =
    process.env.KEEPER_CHECKPOINT_PATH ?? DEFAULT_CHECKPOINT_PATH;
  const contractId = process.env.ROUND_CONTRACT_ID?.trim();
  const rpcUrl = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
  assertNoUrlCredentials(rpcUrl, "RPC_URL");
  const networkPassphrase =
    process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";

  const checkpointResult = loadKeeperCheckpoint(checkpointPath, {
    ...(contractId ? { contractId } : {}),
    networkPassphrase,
  });
  if (process.argv.includes("--preflight")) {
    if (checkpointResult.kind === "missing") {
      console.log(`No checkpoint found at ${checkpointPath}; watch can start cleanly.`);
      return;
    }
    if (checkpointResult.kind === "invalid") {
      console.error(`Checkpoint is invalid at ${checkpointPath}:\n${formatCheckpointDiagnostics(checkpointResult.diagnostics)}`);
      process.exitCode = 1;
      return;
    }
    if (!contractId) {
      console.error("Checkpoint schema is valid, but ROUND_CONTRACT_ID is required to verify contract compatibility.");
      process.exitCode = 1;
      return;
    }
    console.log(`Checkpoint valid: next round ${checkpointResult.checkpoint.nextRoundId}.`);
    return;
  }
  if (checkpointResult.kind === "invalid") {
    throw new Error(
      `checkpoint validation failed; file was left unchanged. Run 'pnpm --filter @sub-rosa/keeper watch -- --preflight' and correct the listed fields before starting:\n${formatCheckpointDiagnostics(checkpointResult.diagnostics)}`,
    );
  }
  const checkpoint =
    checkpointResult.kind === "valid" ? checkpointResult.checkpoint : undefined;
  if (!contractId) throw new Error("missing required env var ROUND_CONTRACT_ID");
  const keeperSecret = reqEnv("KEEPER_SECRET");

  const sdk = new SubRosaClient({
    rpcUrl,
    networkPassphrase,
    contractId,
    secretKey: keeperSecret,
  });
  const drand = quicknet();
  const log = (m: string) => diagnostics.info("progress", `· ${m}`);

  let stopping = false;
  process.on("SIGINT", () => {
    diagnostics.info("watch-sigint-finishing-current-tick-then-exit", "\nwatch: SIGINT — finishing current tick then exit");
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  console.log("Sub Rosa watch-mode keeper");
  console.log("· contract:", contractId);
  console.log("· poll:    ", pollMs, "ms");
  console.log("· Ctrl+C to stop\n");

  while (!stopping) {
    const started = Date.now();
    let roundIds: bigint[];
    try {
      roundIds = await resolveRoundIds(reader, checkpoint);
    } catch (e) {
      console.error("watch: failed to list rounds:", e);
      await sleep(pollMs);
      continue;
    }

    if (roundIds.length === 0) {
      log("no rounds found — waiting");
    }

    for (const roundId of roundIds) {
      if (stopping) break;
      try {
        const tick = await watchRound({ sdk, drand, log }, roundId);
        const active =
          tick.finalStatus !== "Settled" && tick.finalStatus !== "Voided";
        const acted =
          tick.void?.voided ||
          tick.keep?.openedReveal ||
          (tick.keep?.revealed.length ?? 0) > 0 ||
          tick.close?.cleared ||
          tick.close?.settled;
        if (active || acted) {
          console.log(
            `[round ${roundId}] ${summarizeTick(tick)}`,
            acted ? JSON.stringify(tick, bigintReplacer) : "",
          );
        }
      } catch (e) {
        console.error(`[round ${roundId}] tick failed:`, e);
      }
    }

    const elapsed = Date.now() - started;
    const wait = Math.max(0, pollMs - elapsed);
    if (!stopping && wait > 0) await sleep(wait);
  }

  diagnostics.info("watch-stopped", "watch: stopped");
}

main().catch((err) => {
  diagnostics.error("watch-keeper-failed", "watch keeper failed:", { "err_0": normalizeError(err) });
  process.exit(1);
});
