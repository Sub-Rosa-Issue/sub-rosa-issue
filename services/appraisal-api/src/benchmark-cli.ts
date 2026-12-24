#!/usr/bin/env node
// Copyright (c) 2026 Sub Rosa contributors
// Local benchmark command. Reads the checked-in workload fixture and prints a
// machine-readable report. Never contacts the appraisal server or a payment
// network.

import { runAppraisalBenchmark } from "./benchmark.js";
import { benchmarkWorkload } from "./fixtures/index.js";
import { pathToFileURL } from "node:url";

import { normalizeError } from "@sub-rosa/logging/errors";

export interface BenchmarkCliOptions {
  warmupRuns?: number;
  measuredRuns?: number;
  help?: boolean;
}

const USAGE = "usage: benchmark [--warmup N] [--runs N]";

export function parseBenchmarkArgs(argv: readonly string[]): BenchmarkCliOptions {
  const options: BenchmarkCliOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--warmup") {
      options.warmupRuns = Number(argv[++i]);
    } else if (arg.startsWith("--warmup=")) {
      options.warmupRuns = Number(arg.slice("--warmup=".length));
    } else if (arg === "--runs") {
      options.measuredRuns = Number(argv[++i]);
    } else if (arg.startsWith("--runs=")) {
      options.measuredRuns = Number(arg.slice("--runs=".length));
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown benchmark argument: ${arg}`);
    }
  }
  return options;
}

export function benchmarkReportJson(options: BenchmarkCliOptions = {}): string {
  const report = runAppraisalBenchmark(benchmarkWorkload.groups, options);
  return `${JSON.stringify(report, null, 2)}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseBenchmarkArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${USAGE}\n`);
    } else {
      process.stdout.write(benchmarkReportJson(options));
    }
  } catch (error) {
    process.stderr.write(`${normalizeError(error).message}\n`);
    process.exitCode = 1;
  }
}
