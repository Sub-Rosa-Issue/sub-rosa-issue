#!/usr/bin/env node
// receipt-cli — export a round receipt from RPC or verify a local file.

import { readFileSync, writeFileSync } from "node:fs";
import { SubRosaClient, parseReceipt, serializeReceipt, verifyReceipt } from "@sub-rosa/sdk";
import {
  buildReceiptIndex,
  loadReceiptIndex,
  lookupReceiptIndex,
  writeReceiptIndex,
} from "./receipt-index.js";

function usage(): never {
  console.error(`
Usage:
  receipt-cli export <roundId>             Fetch receipt from RPC (uses env config)
  receipt-cli verify <receipt.json>        Verify a local receipt file
  receipt-cli index <directory>            Build a bounded public receipt index
  receipt-cli lookup <index.json> <networkFingerprint> <contractId> <roundId>
                                            Exact lookup with stale-file diagnostics

Environment for "export":
  RPC_URL                  Soroban RPC endpoint (default: https://soroban-testnet.stellar.org)
  NETWORK_PASSPHRASE       Network passphrase (default: Test SDF Network ; September 2015)
  CONTRACT_ID              Round contract ID (C…)
`);
  process.exit(1);
}

async function cmdExport(roundIdStr: string) {
  const roundId = BigInt(roundIdStr);
  const rpcUrl = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
  const networkPassphrase =
    process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
  const contractId = process.env.CONTRACT_ID;
  if (!contractId) {
    console.error("CONTRACT_ID env var is required for export");
    process.exit(1);
  }

  const client = new SubRosaClient({ rpcUrl, networkPassphrase, contractId });
  const receipt = await client.exportReceipt(roundId);
  const json = serializeReceipt(receipt);
  const filename = `round-${roundId}-receipt.json`;
  writeFileSync(filename, json, "utf-8");
  console.log(`Wrote ${filename}`);
}

async function cmdVerify(path: string) {
  let json: string;
  try {
    json = readFileSync(path, "utf-8");
  } catch (e) {
    console.error(`Cannot read ${path}: ${e}`);
    process.exit(1);
  }

  let receipt;
  try {
    receipt = parseReceipt(json);
  } catch (e) {
    console.error(`Invalid JSON: ${e}`);
    process.exit(1);
  }

  const result = verifyReceipt(receipt);
  const status = result.valid ? "PASS" : "FAIL";
  console.log(`Verification: ${status}`);
  console.log(`Computed winner: ${result.computedWinner.address ?? "(none)"} = ${result.computedWinner.value ?? "(none)"}`);

  for (const issue of result.issues) {
    const icon = issue.severity === "error" ? "✖" : "⚠";
    const pathStr = issue.path ? ` [${issue.path}]` : "";
    console.log(`  ${icon} [${issue.code}]${pathStr} ${issue.message}`);
  }

  process.exit(result.valid ? 0 : 1);
}

function cmdIndex(directory: string) {
  const { index, diagnostics } = buildReceiptIndex(directory);
  const path = writeReceiptIndex(directory, index);
  console.log(`Indexed ${index.entries.length} network/contract/round group(s) to ${path}`);
  for (const diagnostic of diagnostics) {
    console.error(`Skipped ${diagnostic.path}: ${diagnostic.message}`);
  }
  if (diagnostics.length > 0) process.exitCode = 1;
}

function cmdLookup(
  indexPath: string,
  networkFingerprint: string,
  contractId: string,
  roundId: string,
) {
  const index = loadReceiptIndex(indexPath);
  const result = lookupReceiptIndex(
    indexPath,
    index,
    networkFingerprint,
    contractId,
    roundId,
  );
  for (const file of result.files) console.log(file.path);
  for (const diagnostic of result.stale) {
    console.error(`${diagnostic.message}: ${diagnostic.path}`);
  }
  if (result.files.length === 0 && result.stale.length === 0) {
    console.log("No exact receipt match.");
  }
  if (result.stale.length > 0) process.exitCode = 2;
}

async function main() {
  const cmd = process.argv[2];
  const arg = process.argv[3];
  if (!cmd || !arg) usage();

  switch (cmd) {
    case "export":
      await cmdExport(arg);
      break;
    case "verify":
      await cmdVerify(arg);
      break;
    case "index":
      cmdIndex(arg);
      break;
    case "lookup": {
      const [networkFingerprint, contractId, roundId] = process.argv.slice(4);
      if (!networkFingerprint || !contractId || !roundId) usage();
      cmdLookup(arg, networkFingerprint, contractId, roundId);
      break;
    }
    default:
      usage();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
