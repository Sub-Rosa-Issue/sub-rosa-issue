// SPDX-License-Identifier: MIT
//
// Dry-run resource budget for a single preflight response.
//
// `evaluatePreflight` reports whatever the RPC simulation made available. Some
// responses include a transaction fee and a minimum resource fee, some include
// only counters, and a few omit measurements entirely. This module normalizes
// those values into exact units, compares them with caller thresholds, and
// keeps "not measured" distinct from a measured zero.
//
// The module is pure: it never builds, signs, or submits a transaction.

import type {
  PreflightFeeEstimate,
  PreflightOperation,
  PreflightResourceEstimate,
} from "./preflight.js";

/** One measurable line in the dry-run budget. */
export type PreflightBudgetResource =
  | "transaction_fee"
  | "min_resource_fee"
  | "total_fee"
  | "instructions"
  | "read_only_entries"
  | "read_write_entries";

/** The exact unit each line is expressed in. */
export type PreflightBudgetUnit = "stroops" | "instructions" | "entries";

/** Stable reason code for a single budget line. */
export type PreflightBudgetReasonCode =
  /** The observed value is strictly below the threshold. */
  | "within_budget"
  /** The observed value equals the threshold exactly. */
  | "at_threshold"
  /** The observed value is strictly above the threshold. */
  | "exceeds_budget"
  /** The preflight response did not include this measurement. */
  | "measurement_missing"
  /** No threshold was supplied, so only the observation is reported. */
  | "no_threshold"
  /** The supplied threshold is not a non-negative integer in its unit. */
  | "invalid_threshold"
  /** The observed value cannot be represented exactly in its declared unit. */
  | "inconsistent_unit";

/**
 * Caller-supplied ceilings. Fee fields are stroops; counter fields are counts
 * in the unit named by the field. `bigint` is preferred for fees so values
 * above `Number.MAX_SAFE_INTEGER` stay exact, but safe integer `number`s are
 * accepted for convenience.
 */
export interface PreflightBudgetThresholds {
  transactionFeeStroops?: bigint | number;
  minResourceFeeStroops?: bigint | number;
  /** Ceiling for `transactionFee + minResourceFee`. */
  totalFeeStroops?: bigint | number;
  instructions?: number;
  readOnlyEntries?: number;
  readWriteEntries?: number;
}

/** A normalized observation/threshold pair. */
export interface PreflightBudgetLine {
  resource: PreflightBudgetResource;
  unit: PreflightBudgetUnit;
  /** Exact observed value, or `null` when the response did not measure it. */
  observed: bigint | number | null;
  /** Caller threshold, or `null` when none was supplied. */
  threshold: bigint | number | null;
  /** `threshold - observed`; negative means over budget. `null` if unpaired. */
  headroom: bigint | number | null;
  reason: PreflightBudgetReasonCode;
}

/** The complete dry-run budget report for one preflight response. */
export interface PreflightBudgetReport {
  operation: PreflightOperation;
  /** Whether the underlying preflight succeeded. Never a submission result. */
  preflightOk: boolean;
  lines: PreflightBudgetLine[];
  /** Lines that exceed a threshold or cannot be compared exactly. */
  violations: PreflightBudgetLine[];
  /** Resources the response did not measure. */
  missingMeasurements: PreflightBudgetResource[];
  /** True when every measured value could be normalized exactly. */
  complete: boolean;
  /** True when no line exceeds or invalidates a supplied threshold. */
  withinBudget: boolean;
}

/** The subset of a preflight result this module reads. */
export interface PreflightBudgetSource {
  operation: PreflightOperation;
  ok: boolean;
  fee?: PreflightFeeEstimate;
  resources?: PreflightResourceEstimate;
}

type NormalizedInteger =
  | { ok: true; value: bigint | null }
  | { ok: false };

function normalizeInteger(value: unknown): NormalizedInteger {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value === "bigint") {
    return value < 0n ? { ok: false } : { ok: true, value };
  }
  if (typeof value === "number") {
    if (
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      return { ok: false };
    }
    return { ok: true, value: BigInt(value) };
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return { ok: true, value: BigInt(value) };
  }
  return { ok: false };
}

function normalizeCount(value: unknown): NormalizedInteger {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false };
  }
  return { ok: true, value: BigInt(value) };
}

function hasThreshold(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function line(
  resource: PreflightBudgetResource,
  unit: PreflightBudgetUnit,
  observed: NormalizedInteger,
  thresholdRaw: unknown,
  normalizeThreshold: (value: unknown) => NormalizedInteger,
): PreflightBudgetLine {
  if (!observed.ok) {
    const threshold = hasThreshold(thresholdRaw)
      ? normalizeThreshold(thresholdRaw)
      : ({ ok: true, value: null } as const);
    return {
      resource,
      unit,
      observed: null,
      threshold: threshold.ok ? threshold.value : null,
      headroom: null,
      reason: "inconsistent_unit",
    };
  }

  const threshold = hasThreshold(thresholdRaw)
    ? normalizeThreshold(thresholdRaw)
    : ({ ok: true, value: null } as const);

  if (!threshold.ok) {
    return {
      resource,
      unit,
      observed: observed.value,
      threshold: null,
      headroom: null,
      reason: "invalid_threshold",
    };
  }

  if (observed.value === null) {
    return {
      resource,
      unit,
      observed: null,
      threshold: threshold.value,
      headroom: null,
      reason: "measurement_missing",
    };
  }

  if (threshold.value === null) {
    return {
      resource,
      unit,
      observed: observed.value,
      threshold: null,
      headroom: null,
      reason: "no_threshold",
    };
  }

  const headroom = threshold.value - observed.value;
  const reason: PreflightBudgetReasonCode =
    headroom < 0n
      ? "exceeds_budget"
      : headroom === 0n
        ? "at_threshold"
        : "within_budget";

  return {
    resource,
    unit,
    observed: observed.value,
    threshold: threshold.value,
    headroom,
    reason,
  };
}

function totalFeeLine(
  transactionFee: NormalizedInteger,
  minResourceFee: NormalizedInteger,
  thresholdRaw: unknown,
): PreflightBudgetLine {
  if (!transactionFee.ok || !minResourceFee.ok) {
    const threshold = hasThreshold(thresholdRaw)
      ? normalizeInteger(thresholdRaw)
      : ({ ok: true, value: null } as const);
    return {
      resource: "total_fee",
      unit: "stroops",
      observed: null,
      threshold: threshold.ok ? threshold.value : null,
      headroom: null,
      reason: "inconsistent_unit",
    };
  }

  const observed =
    transactionFee.value !== null && minResourceFee.value !== null
      ? { ok: true as const, value: transactionFee.value + minResourceFee.value }
      : { ok: true as const, value: null };

  return line("total_fee", "stroops", observed, thresholdRaw, normalizeInteger);
}

function toNumber(value: bigint | number | null): number | null {
  if (value === null || typeof value === "number") return value;
  return Number(value);
}

function countLine(
  resource: PreflightBudgetResource,
  unit: PreflightBudgetUnit,
  observed: NormalizedInteger,
  thresholdRaw: unknown,
): PreflightBudgetLine {
  const normalized = line(resource, unit, observed, thresholdRaw, normalizeCount);
  return {
    ...normalized,
    observed: toNumber(normalized.observed),
    threshold: toNumber(normalized.threshold),
    headroom: toNumber(normalized.headroom),
  };
}

function isViolation(line: PreflightBudgetLine): boolean {
  if (
    line.reason === "exceeds_budget" ||
    line.reason === "inconsistent_unit" ||
    line.reason === "invalid_threshold"
  ) {
    return true;
  }
  return line.reason === "measurement_missing" && line.threshold !== null;
}

/**
 * Normalize one preflight response into a typed dry-run budget report.
 *
 * Fees are reported in stroops as `bigint`; resource counters are reported in
 * their own units as integers. A counter that is absent is `null` with
 * `measurement_missing`; a counter that is actually zero stays `0`.
 *
 * @param result - One `evaluatePreflight` result. Nothing is submitted.
 * @param thresholds - Optional ceilings in exact units.
 */
export function evaluatePreflightBudget(
  result: PreflightBudgetSource,
  thresholds: PreflightBudgetThresholds = {},
): PreflightBudgetReport {
  const fee = result.fee;
  const resources = result.resources;

  const transactionFee = normalizeInteger(fee?.transactionFee);
  const minResourceFee = normalizeInteger(fee?.minResourceFee);

  const lines: PreflightBudgetLine[] = [
    line(
      "transaction_fee",
      "stroops",
      transactionFee,
      thresholds.transactionFeeStroops,
      normalizeInteger,
    ),
    line(
      "min_resource_fee",
      "stroops",
      minResourceFee,
      thresholds.minResourceFeeStroops,
      normalizeInteger,
    ),
    totalFeeLine(transactionFee, minResourceFee, thresholds.totalFeeStroops),
    countLine(
      "instructions",
      "instructions",
      normalizeCount(resources?.instructions),
      thresholds.instructions,
    ),
    countLine(
      "read_only_entries",
      "entries",
      normalizeCount(resources?.readOnlyEntries),
      thresholds.readOnlyEntries,
    ),
    countLine(
      "read_write_entries",
      "entries",
      normalizeCount(resources?.readWriteEntries),
      thresholds.readWriteEntries,
    ),
  ];

  const violations = lines.filter(isViolation);
  const missingMeasurements = lines
    .filter((item) => item.reason === "measurement_missing")
    .map((item) => item.resource);

  return {
    operation: result.operation,
    preflightOk: result.ok,
    lines,
    violations,
    missingMeasurements,
    complete: lines.every(
      (item) =>
        item.reason !== "measurement_missing" &&
        item.reason !== "inconsistent_unit",
    ),
    withinBudget: violations.length === 0,
  };
}
