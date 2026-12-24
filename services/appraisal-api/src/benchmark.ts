// Copyright (c) 2026 Sub Rosa contributors
// Deterministic, in-process appraisal benchmark.
//
// The runner exercises only `parseAppraisalRequest` + `appraise`. It never
// builds a payment quote, opens a socket, or calls the x402 client, so a
// benchmark run cannot move funds or reach a live service.

import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { normalizeError } from "@sub-rosa/logging/errors";

import {
  APPRAISAL_MODEL,
  AppraisalInputError,
  appraise,
  parseAppraisalRequest,
  type Appraisal,
} from "./appraisal.js";

export const APPRAISAL_BENCHMARK_VERSION = "subrosa-appraisal-benchmark/v1";

export const DEFAULT_BENCHMARK_WARMUP_RUNS = 2;
export const DEFAULT_BENCHMARK_MEASURED_RUNS = 10;
export const MAX_BENCHMARK_WARMUP_RUNS = 100;
export const MAX_BENCHMARK_MEASURED_RUNS = 1_000;
export const MAX_BENCHMARK_REQUESTS_PER_GROUP = 1_000;
export const MAX_BENCHMARK_GROUPS = 32;

export class AppraisalBenchmarkError extends Error {
  readonly name = "AppraisalBenchmarkError";
}

export interface AppraisalBenchmarkGroup {
  name: string;
  /** Raw appraisal request bodies. Invalid entries are reported, not thrown. */
  requests: readonly unknown[];
}

export interface AppraisalBenchmarkOptions {
  /** Full unmeasured passes over every group before timing starts. */
  warmupRuns?: number;
  /** Alias for warmupRuns. */
  warmup?: number;
  /** Timed passes over every group. */
  measuredRuns?: number;
  /** Alias for measuredRuns. */
  runs?: number;
  /** Monotonic millisecond source. Injectable for deterministic tests. */
  now?: () => number;
}

export interface BenchmarkTimingSummary {
  samples: number;
  minMs: number | null;
  meanMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  totalMs: number;
}

export interface BenchmarkFailure {
  /** 1-based measured run index. Warm-up failures are not reported. */
  run: number;
  requestIndex: number;
  message: string;
}

export interface AppraisalBenchmarkGroupReport {
  name: string;
  requestCount: number;
  warmupRuns: number;
  measuredRuns: number;
  counts: {
    attempts: number;
    successes: number;
    failures: number;
  };
  timing: BenchmarkTimingSummary;
  failures: BenchmarkFailure[];
  /** Stable digest of the successful appraisal outputs, or null when empty. */
  outputDigest: string | null;
}

export interface AppraisalBenchmarkReport {
  version: typeof APPRAISAL_BENCHMARK_VERSION;
  model: typeof APPRAISAL_MODEL;
  config: {
    warmupRuns: number;
    measuredRuns: number;
    groupCount: number;
  };
  groups: AppraisalBenchmarkGroupReport[];
  totals: {
    attempts: number;
    successes: number;
    failures: number;
    samples: number;
    totalMs: number;
  };
}

const round3 = (n: number): number => Math.round(n * 1_000) / 1_000;

function assertRunCount(
  value: number | undefined,
  fallback: number,
  label: string,
  min: number,
  max: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new AppraisalBenchmarkError(
      `${label} must be an integer between ${min} and ${max}`,
    );
  }
  return resolved;
}

function validateGroups(groups: readonly AppraisalBenchmarkGroup[]): void {
  if (groups.length > MAX_BENCHMARK_GROUPS) {
    throw new AppraisalBenchmarkError(
      `benchmark accepts at most ${MAX_BENCHMARK_GROUPS} groups`,
    );
  }
  const names = new Set<string>();
  for (const group of groups) {
    if (typeof group?.name !== "string" || group.name.trim() === "") {
      throw new AppraisalBenchmarkError("benchmark group name must be a non-empty string");
    }
    if (group.name.length > 64) {
      throw new AppraisalBenchmarkError("benchmark group name must be at most 64 characters");
    }
    if (names.has(group.name)) {
      throw new AppraisalBenchmarkError(`duplicate benchmark group: ${group.name}`);
    }
    names.add(group.name);
    if (!Array.isArray(group.requests)) {
      throw new AppraisalBenchmarkError(`benchmark group ${group.name} must contain requests`);
    }
    if (group.requests.length > MAX_BENCHMARK_REQUESTS_PER_GROUP) {
      throw new AppraisalBenchmarkError(
        `benchmark group ${group.name} exceeds ${MAX_BENCHMARK_REQUESTS_PER_GROUP} requests`,
      );
    }
  }
}

function failureMessage(error: unknown): string {
  if (error instanceof AppraisalInputError) return normalizeError(error).message;
  if (error instanceof Error && error.name) return error.name;
  return "appraisal failed";
}

function readTiming(now: () => number, label: string): number {
  const value = now();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AppraisalBenchmarkError(`${label} must return a finite millisecond value`);
  }
  return value;
}

/** Nearest-rank percentile over an already sorted sample set. */
export function benchmarkPercentile(
  sortedSamples: readonly number[],
  percentile: number,
): number | null {
  if (sortedSamples.length === 0) return null;
  if (!Number.isFinite(percentile)) {
    throw new AppraisalBenchmarkError("percentile must be finite");
  }
  if (percentile <= 0) return sortedSamples[0] ?? null;
  if (percentile >= 100) return sortedSamples[sortedSamples.length - 1] ?? null;
  const rank = Math.ceil((percentile / 100) * sortedSamples.length);
  return sortedSamples[Math.min(sortedSamples.length - 1, Math.max(0, rank - 1))] ?? null;
}

function summarizeTiming(samples: readonly number[]): BenchmarkTimingSummary {
  if (samples.length === 0) {
    return {
      samples: 0,
      minMs: null,
      meanMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      totalMs: 0,
    };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((sum, value) => sum + value, 0);
  return {
    samples: samples.length,
    minMs: sorted[0] ?? null,
    meanMs: round3(total / samples.length),
    p50Ms: benchmarkPercentile(sorted, 50),
    p90Ms: benchmarkPercentile(sorted, 90),
    p95Ms: benchmarkPercentile(sorted, 95),
    p99Ms: benchmarkPercentile(sorted, 99),
    maxMs: sorted[sorted.length - 1] ?? null,
    totalMs: round3(total),
  };
}

function outputDigest(outputs: readonly Appraisal[]): string | null {
  if (outputs.length === 0) return null;
  return createHash("sha256").update(JSON.stringify(outputs)).digest("hex");
}

/**
 * Run a bounded, deterministic workload through the in-process valuation
 * model. Warm-up passes are executed but never contribute counts or timings.
 */
export function runAppraisalBenchmark(
  workload:
    | readonly AppraisalBenchmarkGroup[]
    | { groups: readonly AppraisalBenchmarkGroup[] },
  options: AppraisalBenchmarkOptions = {},
): AppraisalBenchmarkReport {
  const groups: readonly AppraisalBenchmarkGroup[] = Array.isArray(workload)
    ? (workload as readonly AppraisalBenchmarkGroup[])
    : (workload as { groups: readonly AppraisalBenchmarkGroup[] }).groups;
  if (!Array.isArray(groups)) {
    throw new AppraisalBenchmarkError("benchmark workload must contain a groups array");
  }
  const warmupRuns = assertRunCount(
    options.warmupRuns ?? options.warmup,
    DEFAULT_BENCHMARK_WARMUP_RUNS,
    "warmupRuns",
    0,
    MAX_BENCHMARK_WARMUP_RUNS,
  );
  const measuredRuns = assertRunCount(
    options.measuredRuns ?? options.runs,
    DEFAULT_BENCHMARK_MEASURED_RUNS,
    "measuredRuns",
    1,
    MAX_BENCHMARK_MEASURED_RUNS,
  );
  validateGroups(groups);

  const now = options.now ?? (() => performance.now());
  const reports: AppraisalBenchmarkGroupReport[] = [];

  for (const group of groups) {
    const samples: number[] = [];
    const outputs: Appraisal[] = [];
    const failures: BenchmarkFailure[] = [];

    const exercise = (report: boolean, run: number): void => {
      group.requests.forEach((request: unknown, requestIndex: number) => {
        const started = readTiming(now, "benchmark clock");
        let appraisal: Appraisal | null = null;
        let failure: string | null = null;
        try {
          appraisal = appraise(parseAppraisalRequest(request));
        } catch (error) {
          failure = failureMessage(error);
        }
        const finished = readTiming(now, "benchmark clock");
        const elapsed = finished - started;
        if (elapsed < 0) {
          throw new AppraisalBenchmarkError("benchmark clock must not move backwards");
        }
        if (!report) return;
        if (failure !== null) {
          failures.push({ run, requestIndex, message: failure });
          return;
        }
        samples.push(elapsed);
        if (appraisal) outputs.push(appraisal);
      });
    };

    for (let run = 0; run < warmupRuns; run++) exercise(false, run + 1);
    for (let run = 0; run < measuredRuns; run++) exercise(true, run + 1);

    const attempts = group.requests.length * measuredRuns;
    reports.push({
      name: group.name,
      requestCount: group.requests.length,
      warmupRuns,
      measuredRuns,
      counts: {
        attempts,
        successes: samples.length,
        failures: failures.length,
      },
      timing: summarizeTiming(samples),
      failures,
      outputDigest: outputDigest(outputs),
    });
  }

  return {
    version: APPRAISAL_BENCHMARK_VERSION,
    model: APPRAISAL_MODEL,
    config: { warmupRuns, measuredRuns, groupCount: groups.length },
    groups: reports,
    totals: {
      attempts: reports.reduce((sum, group) => sum + group.counts.attempts, 0),
      successes: reports.reduce((sum, group) => sum + group.counts.successes, 0),
      failures: reports.reduce((sum, group) => sum + group.counts.failures, 0),
      samples: reports.reduce((sum, group) => sum + group.timing.samples, 0),
      totalMs: round3(reports.reduce((sum, group) => sum + group.timing.totalMs, 0)),
    },
  };
}
