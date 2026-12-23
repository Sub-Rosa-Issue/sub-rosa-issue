#!/usr/bin/env node
import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger, writeData } from '@sub-rosa/logging';
const diagnostics = createLogger("services.receipt-cli.src.index");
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
  diagnostics.error("usage-receipt-cli-export-roundid-fetch-receipt-from-rpc", `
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
    diagnostics.error("contract-id-env-var-is-required-for-export", "CONTRACT_ID env var is required for export");
    process.exit(1);
  }

  const client = new SubRosaClient({ rpcUrl, networkPassphrase, contractId });
  const receipt = await client.exportReceipt(roundId);
  const json = serializeReceipt(receipt);
  const filename = `round-${roundId}-receipt.json`;
  writeFileSync(filename, json, "utf-8");
  diagnostics.info("wrote", `Wrote ${filename}`);
}

async function cmdVerify(path: string, jsonMode: boolean, artifactPath?: string) {
  let rawJson: string;
  try {
    rawJson = await readCappedReceiptInput(path);
  } catch (e) {
    const message = e instanceof ReceiptInputTooLargeError
      ? e.message
      : `Cannot read file: ${normalizeError(e).message}`;
    if (jsonMode) {
      writeData(JSON.stringify(buildJsonOutput(null, null, {
        code: "parse_error",
        message,
      }), null, 2));
    } else {
      diagnostics.error("cannot-read", e instanceof ReceiptInputTooLargeError ? message : `Cannot read ${path}: ${normalizeError(e).message}`);
    }
    process.exit(1);
  }

  let receipt;
  try {
    receipt = parseReceipt(rawJson);
  } catch (e) {
    if (jsonMode) {
      writeData(JSON.stringify(buildJsonOutput(null, null, {
        code: "parse_error",
        message: `Invalid JSON: ${normalizeError(e).message}`,
      }), null, 2));
    } else {
      diagnostics.error("invalid-json", `Invalid JSON: ${normalizeError(e).message}`);
    }
    process.exit(1);
  }

  const result = verifyReceipt(receipt);

  if (artifactPath) {
    let computedChecksum = "";
    try {
      const data = readFileSync(artifactPath);
      computedChecksum = createHash("sha256").update(data).digest("hex");
    } catch (e: any) {
      const message = `Cannot read artifact file: ${normalizeError(e).message}`;
      result.valid = false;
      result.issues.push({
        severity: "error",
        code: "missing_artifact_file",
        message,
        path: artifactPath,
      });
      if (jsonMode) {
        writeData(JSON.stringify(buildJsonOutput(receipt, result, null), null, 2));
      } else {
        diagnostics.error("error", `Error: ${message}`);
      }
      process.exit(1);
    }

    if (!receipt.artifactChecksum) {
      const message = "Missing checksum metadata in receipt";
      result.valid = false;
      result.issues.push({
        severity: "error",
        code: "missing_checksum_metadata",
        message,
      });
      if (jsonMode) {
        writeData(JSON.stringify(buildJsonOutput(receipt, result, null), null, 2));
      } else {
        diagnostics.error("error-2", `Error: ${message}`);
      }
      process.exit(1);
    }

    if (receipt.artifactChecksum !== computedChecksum) {
      const message = `Checksum mismatch. Expected: ${receipt.artifactChecksum}, computed: ${computedChecksum}`;
      result.valid = false;
      result.issues.push({
        severity: "error",
        code: "checksum_mismatch",
        message,
      });
      if (jsonMode) {
        writeData(JSON.stringify(buildJsonOutput(receipt, result, null), null, 2));
      } else {
        diagnostics.error("error-3", `Error: ${message}`);
      }
      process.exit(1);
    }
  }

  if (jsonMode) {
    writeData(JSON.stringify(buildJsonOutput(receipt, result, null), null, 2));
    process.exit(result.valid ? 0 : 1);
  }

  const status = result.valid ? "PASS" : "FAIL";
  diagnostics.info("verification", `Verification: ${status}`);
  if (artifactPath && result.valid) {
    diagnostics.info("artifact-verification-pass", "Artifact verification: PASS");
  }
  diagnostics.info("computed-winner", `Computed winner: ${result.computedWinner.address ?? "(none)"} = ${result.computedWinner.value ?? "(none)"}`);

  for (const issue of result.issues) {
    const icon = issue.severity === "error" ? "✖" : "⚠";
    const pathStr = issue.path ? ` [${issue.path}]` : "";
    diagnostics.info("progress-7", `  ${icon} [${issue.code}]${pathStr} ${issue.message}`);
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
  if (!cmd) usage();

  switch (cmd) {
    case "export": {
      const arg = process.argv[3];
      if (!arg) usage();
      await cmdExport(arg);
      break;
    }
    case "verify": {
      const args = process.argv.slice(3);
      const jsonMode = args.includes("--json");
      const verifyChecksumIdx = args.indexOf("--verify-artifact-checksum");
      let artifactPath: string | undefined = undefined;
      let filteredArgs = [...args];
      if (verifyChecksumIdx !== -1) {
        const nextArg = args[verifyChecksumIdx + 1];
        if (nextArg && !nextArg.startsWith("--")) {
          artifactPath = nextArg;
          filteredArgs.splice(verifyChecksumIdx, 2);
        } else {
          usage();
        }
      }
      const path = filteredArgs.find((a) => !a.startsWith("--"));
      if (!path) usage();
      await cmdVerify(path, jsonMode, artifactPath);
      break;
    }
    case "redact": {
      const arg = process.argv[3];
      if (!arg) usage();
      await cmdRedact(arg, process.argv[4]);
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
  diagnostics.error("progress-8", normalizeError(e));
  process.exit(1);
});
