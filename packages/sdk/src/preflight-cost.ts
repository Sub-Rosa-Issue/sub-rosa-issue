// Copyright (c) 2026 Sub Rosa contributors
//
// Aggregate Soroban simulation costs across several preflight results, so a
// developer can size a whole round (create, commit, reveal, settle, ...) before
// running an integration demo. Pure and offline: it only reads results that
// `evaluatePreflight` already produced.
//
// Every quantity is a non-negative integer held as a `bigint` while reducing and
// reported as a decimal string, so the report survives JSON and nothing is ever
// rounded through a double.

import type { PreflightOperation, PreflightResult } from "./preflight.js";

export const PREFLIGHT_COST_REPORT_VERSION = 1;

/** The estimates that can be summed and compared. */
export const PREFLIGHT_COST_METRICS = [
  "baseFee",
  "resourceFee",
  "instructions",
  "readOnlyEntries",
  "readWriteEntries",
] as const;
export type PreflightCostMetric = (typeof PREFLIGHT_COST_METRICS)[number];

/** Total and peak for one metric over the successful samples of a group. */
export interface PreflightMetricSummary {
  /** Sum over samples that reported this metric, as a decimal string. */
  total: string;
  /** Largest single-sample value, as a decimal string. `null` when none reported. */
  peak: string | null;
  /** Successful samples that reported this metric. */
  samples: number;
  /** Successful samples that did not report it. Non-zero means incomplete. */
  missing: number;
}

export type PreflightCostMetrics = Record<PreflightCostMetric, PreflightMetricSummary>;

export interface PreflightCostGroup {
  /** Every result seen for the operation, successful or not. */
  attempts: number;
  succeeded: number;
  failed: number;
  metrics: PreflightCostMetrics;
  /**
   * True when the figures cannot be trusted as a full estimate: a successful
   * sample lacked a metric, or there was no successful sample at all.
   */
  incomplete: boolean;
  /** Names of the metrics some successful sample did not report. */
  missingMetrics: PreflightCostMetric[];
}

export interface PreflightCostFailure {
  /** Position of the result in the input array. */
  index: number;
  operation: PreflightOperation;
  kind: string;
  message: string;
  /** Partial estimates the failed simulation still reported. Never summed. */
  estimates: Partial<Record<PreflightCostMetric, string>>;
}

export interface PreflightCostReport {
  version: typeof PREFLIGHT_COST_REPORT_VERSION;
  /** Per-operation groups, keyed in a fixed lifecycle order. */
  operations: Partial<Record<PreflightOperation, PreflightCostGroup>>;
  /** All operations together. */
  overall: PreflightCostGroup;
  /** Failed operations, in input order, kept apart from the successful samples. */
  failures: PreflightCostFailure[];
  /**
   * Base fee and resource fee are reported as the SDK returns them
   * (`fee.transactionFee` and `fee.minResourceFee`). This is their plain sum
   * over successful samples that reported both, for a quick budget figure.
   */
  combinedFee: PreflightMetricSummary;
  incomplete: boolean;
}

/** Accepts a real `PreflightResult` or a plain object of the same shape. */
export type PreflightCostInput = Pick<PreflightResult<unknown>, "ok" | "operation"> & {
  fee?: { transactionFee?: number | bigint; minResourceFee?: number | bigint };
  resources?: {
    instructions?: number | bigint;
    readOnlyEntries?: number | bigint;
    readWriteEntries?: number | bigint;
  };
  error?: { kind?: string; message?: string };
};

export class PreflightCostInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreflightCostInputError";
  }
}

const LIFECYCLE_ORDER: readonly PreflightOperation[] = [
  "create_round",
  "commit",
  "open_reveal",
  "reveal",
  "clear",
  "settle",
  "void",
];

type Sample = Partial<Record<PreflightCostMetric, bigint>>;

/**
 * Read one estimate. A `bigint` is exact. A `number` is accepted only when it is
 * a safe non-negative integer: a larger one has already lost precision upstream,
 * so reporting it as exact would be false, and it is refused instead.
 */
function readQuantity(
  value: number | bigint | undefined,
  metric: PreflightCostMetric,
  index: number,
): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new PreflightCostInputError(`result ${index}: ${metric} is negative`);
    }
    return value;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PreflightCostInputError(
      `result ${index}: ${metric} (${String(value)}) is not an exact non-negative integer; pass a bigint`,
    );
  }
  return BigInt(value);
}

function sampleOf(result: PreflightCostInput, index: number): Sample {
  const sample: Sample = {};
  const set = (metric: PreflightCostMetric, value: number | bigint | undefined) => {
    const exact = readQuantity(value, metric, index);
    if (exact !== undefined) sample[metric] = exact;
  };
  set("baseFee", result.fee?.transactionFee);
  set("resourceFee", result.fee?.minResourceFee);
  set("instructions", result.resources?.instructions);
  set("readOnlyEntries", result.resources?.readOnlyEntries);
  set("readWriteEntries", result.resources?.readWriteEntries);
  return sample;
}

interface MetricAccumulator {
  total: bigint;
  peak: bigint | null;
  samples: number;
  missing: number;
}

const newAccumulator = (): MetricAccumulator => ({ total: 0n, peak: null, samples: 0, missing: 0 });

interface GroupAccumulator {
  attempts: number;
  succeeded: number;
  failed: number;
  metrics: Record<PreflightCostMetric, MetricAccumulator>;
}

const newGroup = (): GroupAccumulator => ({
  attempts: 0,
  succeeded: 0,
  failed: 0,
  metrics: Object.fromEntries(
    PREFLIGHT_COST_METRICS.map((metric) => [metric, newAccumulator()]),
  ) as Record<PreflightCostMetric, MetricAccumulator>,
});

function addValue(acc: MetricAccumulator, value: bigint | undefined): void {
  if (value === undefined) {
    acc.missing += 1;
    return;
  }
  acc.samples += 1;
  acc.total += value;
  if (acc.peak === null || value > acc.peak) acc.peak = value;
}

function addSuccess(group: GroupAccumulator, sample: Sample): void {
  group.attempts += 1;
  group.succeeded += 1;
  for (const metric of PREFLIGHT_COST_METRICS) addValue(group.metrics[metric], sample[metric]);
}

function summarizeMetric(acc: MetricAccumulator): PreflightMetricSummary {
  return {
    total: acc.total.toString(),
    peak: acc.peak === null ? null : acc.peak.toString(),
    samples: acc.samples,
    missing: acc.missing,
  };
}

function finishGroup(group: GroupAccumulator): PreflightCostGroup {
  const metrics = Object.fromEntries(
    PREFLIGHT_COST_METRICS.map((metric) => [metric, summarizeMetric(group.metrics[metric])]),
  ) as PreflightCostMetrics;
  const missingMetrics = PREFLIGHT_COST_METRICS.filter((metric) => metrics[metric].missing > 0);
  return {
    attempts: group.attempts,
    succeeded: group.succeeded,
    failed: group.failed,
    metrics,
    incomplete: group.succeeded === 0 || missingMetrics.length > 0,
    missingMetrics: [...missingMetrics],
  };
}

function estimatesOf(sample: Sample): PreflightCostFailure["estimates"] {
  const out: PreflightCostFailure["estimates"] = {};
  for (const metric of PREFLIGHT_COST_METRICS) {
    const value = sample[metric];
    if (value !== undefined) out[metric] = value.toString();
  }
  return out;
}

/**
 * Reduce preflight results into per-operation and overall cost totals.
 *
 * Failed results never contribute to a total or a peak: they are listed in
 * `failures`, with whatever partial estimate they carried, so a failed settle
 * cannot be mistaken for a cheap one. Repeated operations (several reveals) add
 * up. A successful sample that omitted an estimate marks its group `incomplete`.
 */
export function summarizePreflightCosts(
  results: readonly PreflightCostInput[],
): PreflightCostReport {
  const groups = new Map<PreflightOperation, GroupAccumulator>();
  const overall = newGroup();
  const combined = newAccumulator();
  const failures: PreflightCostFailure[] = [];

  results.forEach((result, index) => {
    const group = groups.get(result.operation) ?? newGroup();
    groups.set(result.operation, group);
    const sample = sampleOf(result, index);

    if (!result.ok) {
      group.attempts += 1;
      group.failed += 1;
      overall.attempts += 1;
      overall.failed += 1;
      failures.push({
        index,
        operation: result.operation,
        kind: result.error?.kind ?? "unknown",
        message: result.error?.message ?? "preflight failed",
        estimates: estimatesOf(sample),
      });
      return;
    }

    addSuccess(group, sample);
    addSuccess(overall, sample);
    addValue(
      combined,
      sample.baseFee !== undefined && sample.resourceFee !== undefined
        ? sample.baseFee + sample.resourceFee
        : undefined,
    );
  });

  const operations: PreflightCostReport["operations"] = {};
  for (const operation of LIFECYCLE_ORDER) {
    const group = groups.get(operation);
    if (group) operations[operation] = finishGroup(group);
  }

  const overallGroup = finishGroup(overall);
  const combinedFee = summarizeMetric(combined);
  return {
    version: PREFLIGHT_COST_REPORT_VERSION,
    operations,
    overall: overallGroup,
    failures,
    combinedFee,
    incomplete:
      overallGroup.incomplete ||
      Object.values(operations).some((group) => group.incomplete),
  };
}
