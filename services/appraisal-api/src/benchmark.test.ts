// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  APPRAISAL_BENCHMARK_VERSION,
  AppraisalBenchmarkError,
  MAX_BENCHMARK_MEASURED_RUNS,
  benchmarkPercentile,
  runAppraisalBenchmark,
} from "./benchmark.js";
import { benchmarkWorkload } from "./fixtures/index.js";

const REQUEST = {
  itemRef: "sub-rosa://bench/1",
  basePrice: 100,
  category: "grant",
  attributes: { quality: 80, demand: 60, scarcity: 40, risk: 20 },
};

function fixedNow(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index];
    if (value === undefined) throw new Error("timing sequence exhausted");
    index += 1;
    return value;
  };
}

test("warm-up passes are excluded from counts, samples, and timings", () => {
  const now = fixedNow([0, 5, 100, 105, 200, 201, 300, 305, 400, 410]);
  const report = runAppraisalBenchmark(
    [{ name: "grant", requests: [REQUEST] }],
    { warmupRuns: 2, measuredRuns: 3, now },
  );

  assert.equal(report.config.warmupRuns, 2);
  assert.equal(report.config.measuredRuns, 3);
  const group = report.groups[0]!;
  assert.equal(group.requestCount, 1);
  assert.deepEqual(group.counts, { attempts: 3, successes: 3, failures: 0 });
  assert.deepEqual(group.timing, {
    samples: 3,
    minMs: 1,
    meanMs: 5.333,
    p50Ms: 5,
    p90Ms: 10,
    p95Ms: 10,
    p99Ms: 10,
    maxMs: 10,
    totalMs: 16,
  });
  assert.deepEqual(group.failures, []);
  assert.equal(report.totals.samples, 3);
  assert.equal(report.version, APPRAISAL_BENCHMARK_VERSION);
});

test("failed inputs are reported without stopping the run or echoing values", () => {
  const invalid = { itemRef: "", basePrice: 0, attributes: { quality: 50 } };
  const report = runAppraisalBenchmark(
    [{ name: "mixed", requests: [REQUEST, invalid] }],
    { warmupRuns: 0, measuredRuns: 2, now: fixedNow(Array(8).fill(1)) },
  );

  const group = report.groups[0]!;
  assert.deepEqual(group.counts, { attempts: 4, successes: 2, failures: 2 });
  assert.equal(group.timing.samples, 2);
  assert.equal(group.failures.length, 2);
  assert.deepEqual(group.failures[0], {
    run: 1,
    requestIndex: 1,
    message: "itemRef must be a non-empty string",
  });
  assert.deepEqual(group.failures[1], {
    run: 2,
    requestIndex: 1,
    message: "itemRef must be a non-empty string",
  });
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /quality/);
});

test("empty groups report zero counts and null percentiles", () => {
  const report = runAppraisalBenchmark([{ name: "empty", requests: [] }], {
    warmupRuns: 0,
    measuredRuns: 5,
    now: () => {
      throw new Error("empty groups must not read the clock");
    },
  });

  const group = report.groups[0]!;
  assert.equal(group.requestCount, 0);
  assert.deepEqual(group.counts, { attempts: 0, successes: 0, failures: 0 });
  assert.deepEqual(group.timing, {
    samples: 0,
    minMs: null,
    meanMs: null,
    p50Ms: null,
    p90Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    totalMs: 0,
  });
  assert.equal(group.outputDigest, null);
  assert.equal(report.totals.attempts, 0);
});

test("invalid workload sizes are rejected before any work", () => {
  const groups = [{ name: "grant", requests: [REQUEST] }];
  for (const warmupRuns of [-1, 1.5, NaN, Infinity, 101]) {
    assert.throws(
      () => runAppraisalBenchmark(groups, { warmupRuns, measuredRuns: 1, now: () => 0 }),
      AppraisalBenchmarkError,
    );
  }
  for (const measuredRuns of [0, -1, 1.5, NaN, Infinity, MAX_BENCHMARK_MEASURED_RUNS + 1]) {
    assert.throws(
      () => runAppraisalBenchmark(groups, { warmupRuns: 0, measuredRuns, now: () => 0 }),
      AppraisalBenchmarkError,
    );
  }
  assert.throws(
    () =>
      runAppraisalBenchmark(
        [{ name: "too-big", requests: Array.from({ length: 1001 }, () => REQUEST) }],
        { warmupRuns: 0, measuredRuns: 1, now: () => 0 },
      ),
    AppraisalBenchmarkError,
  );
  assert.throws(
    () =>
      runAppraisalBenchmark(
        [
          { name: "dup", requests: [REQUEST] },
          { name: "dup", requests: [REQUEST] },
        ],
        { warmupRuns: 0, measuredRuns: 1, now: () => 0 },
      ),
    AppraisalBenchmarkError,
  );
  assert.throws(
    () => runAppraisalBenchmark([{ name: " ", requests: [] }], { measuredRuns: 1 }),
    AppraisalBenchmarkError,
  );
});

test("identical inputs and timings produce an identical report", () => {
  const run = () =>
    runAppraisalBenchmark(benchmarkWorkload.groups, {
      warmupRuns: 1,
      measuredRuns: 2,
      now: fixedNow(Array(30).fill(0).map((_, index) => index)),
    });
  assert.deepEqual(run(), run());
});

test("benchmark never performs a network request", () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("network access is forbidden in the benchmark");
  }) as typeof fetch;
  try {
    const report = runAppraisalBenchmark(benchmarkWorkload.groups, {
      warmupRuns: 0,
      measuredRuns: 1,
      now: () => 0,
    });
    assert.equal(report.totals.failures, 0);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("percentile uses the nearest rank and handles empty samples", () => {
  const sorted = [1, 2, 3, 4];
  assert.equal(benchmarkPercentile(sorted, 0), 1);
  assert.equal(benchmarkPercentile(sorted, 50), 2);
  assert.equal(benchmarkPercentile(sorted, 90), 4);
  assert.equal(benchmarkPercentile(sorted, 100), 4);
  assert.equal(benchmarkPercentile([], 50), null);
  assert.throws(() => benchmarkPercentile(sorted, NaN), AppraisalBenchmarkError);
});
