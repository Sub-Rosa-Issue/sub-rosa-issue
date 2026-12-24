// Copyright (c) 2026 Sub Rosa contributors
// Offline quote inspection: compare a proposed 402 appraisal quote against
// client expectations without starting a paid request.
//
// Usage:
//   tsx scripts/compare-quote.ts \
//     --fixture src/fixtures/proposed-quote.json \
//     --expected scripts/fixtures/expected-quote.json \
//     --now 1700000000 [--json]
//
// Reads a proposed quote fixture (a 402 `PaymentRequired` shape) and expected
// settings (asset, destination, price cap, expiry) plus an explicit reference
// time, then reports stable mismatch codes (asset, destination, price, expiry)
// as text or JSON. No payment headers, secrets, or network calls are involved.
//
// Example expected-settings JSON:
//   { "asset": "USDC", "destination": "G...", "maxAmountStroops": 1000000, "expiresAt": 1700000060 }

import { readFileSync } from "node:fs";

import { writeData } from "@sub-rosa/logging";
import { normalizeError } from "@sub-rosa/logging/errors";

import { comparePaymentQuote } from "../src/client.js";

type CliArgs = {
  fixture?: string;
  expected?: string;
  asset?: string;
  destination?: string;
  price?: string;
  maxAmountStroops?: string;
  expiresAt?: string;
  now?: string;
  json?: boolean;
};

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const key = token.slice(0, eq);
      const value = token.slice(eq + 1);
      setArg(args, key, value);
      continue;
    }
    const next = argv[i + 1];
    switch (token) {
      case "--fixture":
        args.fixture = next;
        i += 1;
        break;
      case "--expected":
        args.expected = next;
        i += 1;
        break;
      case "--asset":
        args.asset = next;
        i += 1;
        break;
      case "--destination":
        args.destination = next;
        i += 1;
        break;
      case "--price":
        args.price = next;
        i += 1;
        break;
      case "--max-amount-stroops":
        args.maxAmountStroops = next;
        i += 1;
        break;
      case "--expires-at":
        args.expiresAt = next;
        i += 1;
        break;
      case "--now":
        args.now = next;
        i += 1;
        break;
      case "--json":
        args.json = true;
        break;
      default:
        // ignore unknown
    }
  }
  return args;
}

function setArg(args: CliArgs, key: string, value: string): void {
  const name = key.replace(/^--/, "");
  switch (name) {
    case "fixture":
      args.fixture = value;
      break;
    case "expected":
      args.expected = value;
      break;
    case "asset":
      args.asset = value;
      break;
    case "destination":
      args.destination = value;
      break;
    case "price":
      args.price = value;
      break;
    case "max-amount-stroops":
    case "max_amount_stroops":
      args.maxAmountStroops = value;
      break;
    case "expires-at":
    case "expires_at":
      args.expiresAt = value;
      break;
    case "now":
      args.now = value;
      break;
    case "json":
      args.json = value !== "false" && value !== "0";
      break;
  }
}

function fail(message: string): never {
  process.stderr.write(`compare-quote: ${message}\n`);
  process.exit(1);
}

function parseBigIntStroops(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(`${label} must be a non-negative safe integer stroops`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      fail(`${label} must be a non-negative integer stroops`);
    }
    return BigInt(trimmed);
  }
  fail(`${label} is required`);
}

function parseNowSeconds(value: string | undefined): number {
  if (!value) fail("--now <unix seconds> is required");
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    fail(`--now must be a non-negative integer unix seconds, got ${JSON.stringify(value)}`);
  }
  return n;
}

function buildExpected(args: CliArgs): NonNullable<Parameters<typeof comparePaymentQuote>[1]> {
  const expected: NonNullable<Parameters<typeof comparePaymentQuote>[1]> = {
    maxAmountStroops: 0n,
  };
  let assetSet = false;
  let destinationSet = false;
  let expiresAtSet = false;

  if (args.expected) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(args.expected, "utf8"));
    } catch (cause) {
      fail(`could not read --expected ${args.expected}: ${normalizeError(cause).message}`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      fail(`--expected ${args.expected} must be a JSON object`);
    }
    const o = raw as Record<string, unknown>;
    if (o.asset !== undefined) {
      if (typeof o.asset !== "string" || o.asset === "") {
        fail("--expected.asset must be a non-empty string");
      }
      expected.asset = o.asset as string;
      assetSet = true;
    }
    if (o.destination !== undefined) {
      if (typeof o.destination !== "string" || o.destination === "") {
        fail("--expected.destination must be a non-empty string");
      }
      expected.destination = o.destination as string;
      destinationSet = true;
    }
    if (o.maxAmountStroops !== undefined) {
      expected.maxAmountStroops = parseBigIntStroops(o.maxAmountStroops, "expected.maxAmountStroops");
    }
    if (o.expiresAt !== undefined) {
      const n = Number(o.expiresAt);
      if (!Number.isSafeInteger(n) || n < 0) {
        fail("--expected.expiresAt must be a non-negative safe integer unix seconds");
      }
      expected.expiresAt = n;
      expiresAtSet = true;
    }
  }

  if (args.asset) {
    expected.asset = args.asset;
    assetSet = true;
  }
  if (args.destination) {
    expected.destination = args.destination;
    destinationSet = true;
  }
  if (args.price !== undefined) {
    const n = Number(args.price);
    if (!Number.isFinite(n) || n <= 0) {
      fail(`--price must be a positive decimal USDC amount, got ${JSON.stringify(args.price)}`);
    }
    expected.maxAmountStroops = BigInt(Math.round(n * 1e7));
  }
  if (args.maxAmountStroops) {
    expected.maxAmountStroops = parseBigIntStroops(args.maxAmountStroops, "--max-amount-stroops");
  }
  if (args.expiresAt) {
    const n = Number(args.expiresAt);
    if (!Number.isSafeInteger(n) || n < 0) {
      fail("--expires-at must be a non-negative safe integer unix seconds");
    }
    expected.expiresAt = n;
    expiresAtSet = true;
  }

  if (!assetSet) fail("--asset (or --expected.asset) is required");
  if (!destinationSet) fail("--destination (or --expected.destination) is required");
  if (!expiresAtSet) fail("--expires-at (or --expected.expiresAt) is required");

  return expected;
}

function loadFixture(path: string): Parameters<typeof comparePaymentQuote>[0] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    fail(`could not read --fixture ${path}: ${normalizeError(cause).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(`--fixture ${path} must be a JSON object`);
  }
  return raw as Parameters<typeof comparePaymentQuote>[0];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.fixture) fail("--fixture <path> is required");
  const nowSeconds = parseNowSeconds(args.now);

  const fixture = loadFixture(args.fixture);
  const expected = buildExpected(args);

  const result = comparePaymentQuote(fixture, expected, nowSeconds);

  if (args.json) {
    writeData(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    writeData("OK — proposed quote matches expectations");
  } else {
    writeData("MISMATCH — proposed quote does not match expectations:");
    for (const code of result.mismatches) {
      writeData(`  - ${code}`);
    }
  }

  if (!result.ok) process.exit(1);
}

main();
