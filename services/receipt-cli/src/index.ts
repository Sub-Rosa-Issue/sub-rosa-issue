#!/usr/bin/env node
import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger, writeData } from '@sub-rosa/logging';
const diagnostics = createLogger("services.receipt-cli.src.index");
// receipt-cli — export a round receipt from RPC or verify a local file.

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  SubRosaClient,
  buildReceiptTimeline,
  parseReceipt,
  serializeReceipt,
  verifyReceipt,
  redactReceipt,
  compareReceipts,
  type ReceiptComparisonResult,
  type ReceiptTimeline,
} from "@sub-rosa/sdk";
import { MAX_RECEIPT_INPUT_BYTES, ReceiptInputTooLargeError, readCappedReceiptInput } from "./input-limit.js";
import { buildJsonOutput } from "./json-output.js";
import { comparisonExitCode, formatComparisonText } from "./compare.js";

function usage(): never {
  diagnostics.error("usage-receipt-cli-export-roundid-fetch-receipt-from-rpc", `
Usage:
  receipt-cli export <roundId>             Fetch receipt from RPC (uses env config)
  receipt-cli verify <receipt.json|-> [--json] [--verify-artifact-checksum <artifact-file>]
  receipt-cli timeline <receipt.json|-> [--json]
  receipt-cli redact <receipt.json|-> [out]  Redact sensitive fields for public demo
  receipt-cli compare <left.json|-> <right.json|-> [--json]
                                          Compare two verified receipts offline
                                          (exit 0 equivalent, 1 changed, 2 rejected)

Options for "verify" and "compare":
  --json                                  Print machine-readable verification output
  --verify-artifact-checksum <artifact-file>
                                          Verify the checksum of the required artifact file

Limits:
  Receipt input from files or stdin (-) is capped at ${MAX_RECEIPT_INPUT_BYTES} bytes (1 MiB).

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

async function cmdRedact(inputPath: string, outputPath?: string) {
  let json: string;
  try {
    json = await readCappedReceiptInput(inputPath);
  } catch (e) {
    const message = e instanceof ReceiptInputTooLargeError
      ? e.message
      : `Cannot read ${inputPath}: ${normalizeError(e).message}`;
    diagnostics.error("cannot-read-2", message);
    process.exit(1);
  }

  let receipt;
  try {
    receipt = parseReceipt(json);
  } catch (e) {
    diagnostics.error("invalid-json-2", `Invalid JSON: ${normalizeError(e).message}`);
    process.exit(1);
  }

  const redacted = redactReceipt(receipt);
  const out = serializeReceipt(redacted);
  const outPath = outputPath ?? (inputPath === "-" ? "receipt.redacted.json" : inputPath.replace(/\.json$/, ".redacted.json"));
  writeFileSync(outPath, out, "utf-8");
  diagnostics.info("wrote-redacted-receipt-to", `Wrote redacted receipt to ${outPath}`);
}

async function cmdCompare(leftPath: string, rightPath: string, jsonMode: boolean) {
  const rejected = (side: "left" | "right", message: string): ReceiptComparisonResult => ({
    status: "rejected",
    identity: { network: null, contractId: null, roundId: null },
    metadataChanges: [],
    materialChanges: [],
    rejections: [{ side, code: "parse_error", message }],
  });
  const emit = (result: ReceiptComparisonResult): never => {
    writeData(jsonMode ? JSON.stringify(result, null, 2) : formatComparisonText(result));
    process.exit(comparisonExitCode(result));
  };

  if (leftPath === "-" && rightPath === "-") {
    emit(rejected("right", "only one receipt can be read from stdin (-)"));
  }

  const receipts = [];
  for (const [side, path] of [["left", leftPath], ["right", rightPath]] as const) {
    let rawJson: string;
    try {
      rawJson = await readCappedReceiptInput(path);
    } catch (e) {
      const message = e instanceof ReceiptInputTooLargeError
        ? e.message
        : `Cannot read ${path}: ${normalizeError(e).message}`;
      emit(rejected(side, message));
    }
    try {
      receipts.push(parseReceipt(rawJson!));
    } catch (e) {
      emit(rejected(side, `Invalid JSON: ${normalizeError(e).message}`));
    }
  }

  // compareReceipts runs the existing offline verification on both files
  // before comparing them; no network calls are made.
  emit(compareReceipts(receipts[0]!, receipts[1]!));
}

function formatTimeline(timeline: ReceiptTimeline): string {
  const lines = [
    `Round ${timeline.roundId} (${timeline.status})`,
    `Events: ${timeline.eventCount}`,
    `Ledger span: ${timeline.ledgerSpan?.first ?? "unknown"}-${timeline.ledgerSpan?.last ?? "unknown"}`,
  ];
  for (const phase of timeline.phases) {
    lines.push(
      `${phase.phase}: ${phase.eventCount} event(s), ledgers ${phase.ledgerSpan?.first ?? "unknown"}-${phase.ledgerSpan?.last ?? "unknown"}`,
    );
    for (const ledger of phase.ledgers) {
      lines.push(`  ledger ${ledger.ledger}: ${ledger.events.join(", ")}`);
    }
  }
  return lines.join("\n");
}

async function cmdTimeline(inputPath: string, jsonMode: boolean) {
  let rawJson: string;
  try {
    rawJson = await readCappedReceiptInput(inputPath);
  } catch (e) {
    const message = e instanceof ReceiptInputTooLargeError
      ? e.message
      : `Cannot read ${inputPath}: ${normalizeError(e).message}`;
    diagnostics.error("timeline-cannot-read", message);
    process.exit(1);
  }

  let receipt;
  try {
    receipt = parseReceipt(rawJson);
  } catch (e) {
    diagnostics.error(
      "timeline-invalid-json",
      `Invalid JSON: ${normalizeError(e).message}`,
    );
    process.exit(1);
  }

  const verification = verifyReceipt(receipt);
  const timeline = buildReceiptTimeline(receipt, verification);
  if (!timeline) {
    diagnostics.error(
      "timeline-receipt-verification-failed",
      `Receipt verification failed; refusing to emit timeline (${verification.issues.filter((issue) => issue.severity === "error").length} error(s)).`,
    );
    process.exit(1);
  }

  writeData(
    jsonMode
      ? JSON.stringify(timeline, null, 2)
      : formatTimeline(timeline),
  );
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
    case "compare": {
      const args = process.argv.slice(3);
      const jsonMode = args.includes("--json");
      const paths = args.filter((a) => !a.startsWith("--"));
      if (paths.length !== 2) usage();
      await cmdCompare(paths[0]!, paths[1]!, jsonMode);
      break;
    }
    case "timeline": {
      const args = process.argv.slice(3);
      const jsonMode = args.includes("--json");
      const filteredArgs = args.filter((arg) => arg !== "--json");
      if (filteredArgs.length !== 1) usage();
      await cmdTimeline(filteredArgs[0]!, jsonMode);
      break;
    }
    case "redact": {
      const arg = process.argv[3];
      if (!arg) usage();
      await cmdRedact(arg, process.argv[4]);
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
