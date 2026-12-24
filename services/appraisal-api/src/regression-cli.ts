// Copyright (c) 2026 Sub Rosa contributors
// CLI entrypoint for the offline appraisal fixture regression command.
//
// Usage:
//   node --import tsx src/regression-cli.ts \
//     --requests requests.json --baseline baseline.json \
//     [--max-records N] [--fair-value-threshold T] [--suggested-max-bid-threshold T] \
//     [--output summary.json]
//
// `--requests` is a JSON file containing `{ "requests": [...] }` or a bare array
// of appraisal requests. `--baseline` is a JSON array of previously recorded
// model outputs. The deterministic JSON summary is written to `--output` or
// stdout, and the process exits with the regression exit code (0 = pass, 1 =
// fail). No paid endpoints are called.

import { readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  runRegression,
  regressionToJson,
  type BaselineAppraisalOutput,
  type RegressionInput,
  type RegressionOptions,
} from "./regression.js";
import type { AppraisalRequest } from "./appraisal.js";

interface CliArgs {
  requests: string;
  baseline: string;
  output?: string;
  maxRecords?: number;
  fairValueThreshold?: number;
  suggestedMaxBidThreshold?: number;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { requests: "", baseline: "" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`missing value for ${flag}`);
    }
    switch (flag) {
      case "--requests":
        args.requests = next;
        i += 1;
        break;
      case "--baseline":
        args.baseline = next;
        i += 1;
        break;
      case "--output":
        args.output = next;
        i += 1;
        break;
      case "--max-records":
        args.maxRecords = Number(next);
        i += 1;
        break;
      case "--fair-value-threshold":
        args.fairValueThreshold = Number(next);
        i += 1;
        break;
      case "--suggested-max-bid-threshold":
        args.suggestedMaxBidThreshold = Number(next);
        i += 1;
        break;
      case "--help":
      case "-h":
        process.stdout.write(
          "Usage: regression-cli.ts --requests <file> --baseline <file> [--max-records N] [--fair-value-threshold T] [--suggested-max-bid-threshold T] [--output <file>]\n",
        );
        process.exit(0);
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (!args.requests) {
    throw new Error("--requests is required");
  }
  if (!args.baseline) {
    throw new Error("--baseline is required");
  }
  return args;
}

function loadJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function asRequestArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === "object" && "requests" in value) {
    const requests = (value as { requests: unknown }).requests;
    if (!Array.isArray(requests)) {
      throw new Error("requests file must contain a `requests` array");
    }
    return requests;
  }
  throw new Error("requests file must contain a `requests` array or a bare array of requests");
}

function asBaselineArray(value: unknown): BaselineAppraisalOutput[] {
  if (value && typeof value === "object" && "records" in value) {
    value = value.records;
  }
  if (!Array.isArray(value)) {
    throw new Error("baseline file must contain a JSON array of recorded outputs");
  }
  return value as BaselineAppraisalOutput[];
}

function main(argv: string[]): number {
  const args = parseArgs(argv);
  const input: RegressionInput = {
    requests: asRequestArray(loadJsonFile(args.requests)) as unknown as AppraisalRequest[],
    baseline: asBaselineArray(loadJsonFile(args.baseline)),
  };

  const options: RegressionOptions = {};
  if (args.maxRecords !== undefined) options.maxRecords = args.maxRecords;
  if (args.fairValueThreshold !== undefined) options.fairValueThreshold = args.fairValueThreshold;
  if (args.suggestedMaxBidThreshold !== undefined) {
    options.suggestedMaxBidThreshold = args.suggestedMaxBidThreshold;
  }

  const result = runRegression(input, options);
  const json = regressionToJson(result);
  if (args.output) {
    writeFileSync(args.output, json, "utf8");
  } else {
    process.stdout.write(json);
    process.stdout.write("\n");
  }
  return result.exitCode;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(err instanceof Error ? err.message : String(err));
    process.stderr.write("\n");
    process.exit(1);
  }
}
