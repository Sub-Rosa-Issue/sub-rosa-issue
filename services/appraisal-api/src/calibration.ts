// Copyright (c) 2026 Sub Rosa contributors
// Offline pricing-model calibration report.
//
// Compares appraise() predictions against a labeled local dataset so maintainers
// can see how closely the deterministic model matches expected values. This
// module is pure and offline: it makes no HTTP, RPC, or payment calls, builds no
// payment quotes, and never uses the paid client. Malformed rows are excluded
// with an explicit reason instead of failing the whole report.
//
// Units and rounding:
//   - All monetary values are USDC and reported at 0.01 USDC precision.
//   - Expected values are rounded half up to integer cents with Math.round
//     (expected values are validated as finite and >= 0).
//   - Row errors are computed in exact integer cents:
//       signedError = predicted - expected   (positive means overestimate)
//       absoluteError = |signedError|
//   - Summary means are computed from integer cent totals and rounded half away
//     from zero to the nearest cent.

import { normalizeError } from "@sub-rosa/logging/errors";

import {
  APPRAISAL_MODEL,
  appraise,
  parseAppraisalRequest,
} from "./appraisal.js";

/** Maximum number of dataset rows read. Extra rows are explicitly excluded. */
export const MAX_CALIBRATION_ROWS = 1000;
/** Maximum label/identifier length for a calibration row. */
export const MAX_CALIBRATION_ID_LENGTH = 256;
/** Maximum group key length for a calibration row. */
export const MAX_CALIBRATION_GROUP_LENGTH = 64;
/** Maximum labeled expected value in USDC (bounds cent arithmetic to safe ints). */
export const MAX_EXPECTED_USDC = 1_000_000_000;
/** Maximum predicted value in cents retained in a report row. */
const MAX_REPORTABLE_CENTS = 1_000_000_000_000;

/** Documented rounding rule carried in every report (text and JSON). */
export const CALIBRATION_ROUNDING_NOTE =
  "amounts in USDC at 0.01 precision; expected values rounded half up to cents; row errors in exact cents; summary means rounded half away from zero to cents";

/** Documented row keys. Unknown keys exclude the row. */
export const CALIBRATION_ROW_KEYS = Object.freeze([
  "id",
  "group",
  "expected",
  "request",
] as const);

const ALLOWED_ROW_KEYS: ReadonlySet<string> = new Set(CALIBRATION_ROW_KEYS);

export type CalibrationExclusionReason =
  | "row_limit_exceeded"
  | "row_not_object"
  | "unknown_field"
  | "invalid_id"
  | "invalid_group"
  | "invalid_expected"
  | "invalid_request"
  | "out_of_range";

export interface CalibrationExclusion {
  /** Zero-based position of the row in the input dataset. */
  index: number;
  /** Row id when it was valid and bounded, otherwise omitted. */
  id?: string;
  reason: CalibrationExclusionReason;
  /** Stable, human-readable explanation. Never echoes submitted values. */
  message: string;
}

export interface CalibrationRowResult {
  index: number;
  id: string;
  group: string;
  expectedUsdc: number;
  predictedUsdc: number;
  /** predicted - expected; positive means the model overestimates. */
  signedErrorUsdc: number;
  /** |signedError|. */
  absoluteErrorUsdc: number;
  model: typeof APPRAISAL_MODEL;
  inputsHash: string;
}

export interface CalibrationGroupSummary {
  group: string;
  count: number;
  meanSignedErrorUsdc: number;
  meanAbsoluteErrorUsdc: number;
  maxAbsoluteErrorUsdc: number;
  overestimates: number;
  underestimates: number;
  exactMatches: number;
}

export interface CalibrationOverallSummary {
  count: number;
  meanSignedErrorUsdc: number | null;
  meanAbsoluteErrorUsdc: number | null;
  maxAbsoluteErrorUsdc: number | null;
  overestimates: number;
  underestimates: number;
  exactMatches: number;
}

export interface CalibrationReport {
  model: typeof APPRAISAL_MODEL;
  /** Always 0: the report never makes paid requests. */
  paidRequests: 0;
  /** Always 0: the report never makes network requests. */
  networkRequests: 0;
  rounding: string;
  totalRows: number;
  evaluatedRows: number;
  excludedRows: number;
  rows: CalibrationRowResult[];
  /** Sorted by group key using deterministic code-point order. */
  groups: CalibrationGroupSummary[];
  overall: CalibrationOverallSummary;
  excluded: CalibrationExclusion[];
}

/** Invalid dataset envelope (malformed rows are excluded, not thrown). */
export class CalibrationInputError extends Error {
  readonly name = "CalibrationInputError";
}

interface GroupAccumulator {
  count: number;
  sumSignedCents: number;
  sumAbsCents: number;
  maxAbsCents: number;
  overestimates: number;
  underestimates: number;
  exactMatches: number;
}

function emptyAccumulator(): GroupAccumulator {
  return {
    count: 0,
    sumSignedCents: 0,
    sumAbsCents: 0,
    maxAbsCents: 0,
    overestimates: 0,
    underestimates: 0,
    exactMatches: 0,
  };
}

function addToAccumulator(
  acc: GroupAccumulator,
  signedCents: number,
  absoluteCents: number,
): void {
  acc.count += 1;
  acc.sumSignedCents += signedCents;
  acc.sumAbsCents += absoluteCents;
  if (absoluteCents > acc.maxAbsCents) acc.maxAbsCents = absoluteCents;
  if (signedCents > 0) acc.overestimates += 1;
  else if (signedCents < 0) acc.underestimates += 1;
  else acc.exactMatches += 1;
}

/** Deterministic code-point comparison (independent of locale). */
function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Round an integer rational to the nearest integer, half away from zero. */
function divideRoundedHalfAway(numerator: number, denominator: number): number {
  const negative = numerator < 0;
  const abs = Math.abs(numerator);
  const remainder = abs % denominator;
  const quotient = (abs - remainder) / denominator;
  const rounded = remainder * 2 >= denominator ? quotient + 1 : quotient;
  if (rounded === 0) return 0;
  return negative ? -rounded : rounded;
}

/** Convert integer cents to USDC; normalize -0 to 0. */
function centsToUsdc(cents: number): number {
  return cents === 0 ? 0 : cents / 100;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeGroup(group: string, acc: GroupAccumulator): CalibrationGroupSummary {
  return {
    group,
    count: acc.count,
    meanSignedErrorUsdc: centsToUsdc(
      divideRoundedHalfAway(acc.sumSignedCents, acc.count),
    ),
    meanAbsoluteErrorUsdc: centsToUsdc(
      divideRoundedHalfAway(acc.sumAbsCents, acc.count),
    ),
    maxAbsoluteErrorUsdc: centsToUsdc(acc.maxAbsCents),
    overestimates: acc.overestimates,
    underestimates: acc.underestimates,
    exactMatches: acc.exactMatches,
  };
}

function summarizeOverall(acc: GroupAccumulator): CalibrationOverallSummary {
  if (acc.count === 0) {
    return {
      count: 0,
      meanSignedErrorUsdc: null,
      meanAbsoluteErrorUsdc: null,
      maxAbsoluteErrorUsdc: null,
      overestimates: 0,
      underestimates: 0,
      exactMatches: 0,
    };
  }
  return {
    count: acc.count,
    meanSignedErrorUsdc: centsToUsdc(
      divideRoundedHalfAway(acc.sumSignedCents, acc.count),
    ),
    meanAbsoluteErrorUsdc: centsToUsdc(
      divideRoundedHalfAway(acc.sumAbsCents, acc.count),
    ),
    maxAbsoluteErrorUsdc: centsToUsdc(acc.maxAbsCents),
    overestimates: acc.overestimates,
    underestimates: acc.underestimates,
    exactMatches: acc.exactMatches,
  };
}

/**
 * Build an offline calibration report from a local labeled dataset.
 *
 * Dataset shape:
 *   { "rows": [{ "id": "...", "group"?: "...", "expected": 121.42, "request": {...} }] }
 *
 * Each row request is validated with parseAppraisalRequest (bounds, closed
 * schema, score clamping) and priced with the current appraise() function.
 * The row group is the explicit `group` when supplied, then the request
 * category, then "uncategorized".
 */
export function buildCalibrationReport(raw: unknown): CalibrationReport {
  if (!isPlainObject(raw)) {
    throw new CalibrationInputError("dataset must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (key !== "rows") {
      throw new CalibrationInputError("dataset contains unknown fields");
    }
  }
  if (!Array.isArray(raw.rows)) {
    throw new CalibrationInputError("dataset.rows must be an array");
  }

  const inputRows: unknown[] = raw.rows;
  const results: CalibrationRowResult[] = [];
  const exclusions: CalibrationExclusion[] = [];
  const groupAccs = new Map<string, GroupAccumulator>();
  const overallAcc = emptyAccumulator();

  const exclude = (
    index: number,
    reason: CalibrationExclusionReason,
    message: string,
    id?: string,
  ): void => {
    exclusions.push(id === undefined ? { index, reason, message } : { index, id, reason, message });
  };

  for (let index = 0; index < inputRows.length; index += 1) {
    if (index >= MAX_CALIBRATION_ROWS) {
      exclude(
        index,
        "row_limit_exceeded",
        `dataset exceeds the ${MAX_CALIBRATION_ROWS}-row limit`,
      );
      continue;
    }

    const row = inputRows[index];
    if (!isPlainObject(row)) {
      exclude(index, "row_not_object", "row must be a JSON object");
      continue;
    }
    if (Object.keys(row).some((key) => !ALLOWED_ROW_KEYS.has(key))) {
      exclude(index, "unknown_field", "row contains unknown fields");
      continue;
    }

    const idValue = row.id;
    if (
      typeof idValue !== "string" ||
      idValue.trim() === "" ||
      idValue.length > MAX_CALIBRATION_ID_LENGTH
    ) {
      exclude(
        index,
        "invalid_id",
        `id must be a non-empty string of at most ${MAX_CALIBRATION_ID_LENGTH} characters`,
      );
      continue;
    }
    const id = idValue;

    const expectedValue = row.expected;
    if (typeof expectedValue !== "number" || !Number.isFinite(expectedValue)) {
      exclude(index, "invalid_expected", "expected must be a finite number", id);
      continue;
    }
    if (expectedValue < 0) {
      exclude(index, "invalid_expected", "expected must be >= 0", id);
      continue;
    }
    if (expectedValue > MAX_EXPECTED_USDC) {
      exclude(
        index,
        "invalid_expected",
        `expected must be <= ${MAX_EXPECTED_USDC} USDC`,
        id,
      );
      continue;
    }

    let explicitGroup: string | undefined;
    if (row.group !== undefined) {
      if (
        typeof row.group !== "string" ||
        row.group.trim() === "" ||
        row.group.length > MAX_CALIBRATION_GROUP_LENGTH
      ) {
        exclude(
          index,
          "invalid_group",
          `group must be a non-empty string of at most ${MAX_CALIBRATION_GROUP_LENGTH} characters`,
          id,
        );
        continue;
      }
      explicitGroup = row.group;
    }

    let request;
    try {
      request = parseAppraisalRequest(row.request);
    } catch (caught) {
      const normalized = normalizeError(caught);
      exclude(index, "invalid_request", `request: ${normalized.message}`, id);
      continue;
    }

    const appraisal = appraise(request);
    const predictedScaled = appraisal.fairValue * 100;
    const predictedCents = Math.round(predictedScaled);
    if (
      !Number.isFinite(predictedScaled) ||
      !Number.isSafeInteger(predictedCents) ||
      Math.abs(predictedCents) > MAX_REPORTABLE_CENTS
    ) {
      exclude(
        index,
        "out_of_range",
        "predicted value is outside the reportable range",
        id,
      );
      continue;
    }

    const rawExpectedCents = Math.round(expectedValue * 100);
    const expectedCents = rawExpectedCents === 0 ? 0 : rawExpectedCents;
    const signedCents = predictedCents - expectedCents;
    const absoluteCents = Math.abs(signedCents);
    const category = request.category;
    const group =
      explicitGroup ??
      (category !== undefined && category.trim() !== ""
        ? category
        : "uncategorized");

    results.push({
      index,
      id,
      group,
      expectedUsdc: centsToUsdc(expectedCents),
      predictedUsdc: centsToUsdc(predictedCents),
      signedErrorUsdc: centsToUsdc(signedCents),
      absoluteErrorUsdc: centsToUsdc(absoluteCents),
      model: appraisal.model,
      inputsHash: appraisal.inputsHash,
    });

    let groupAcc = groupAccs.get(group);
    if (!groupAcc) {
      groupAcc = emptyAccumulator();
      groupAccs.set(group, groupAcc);
    }
    addToAccumulator(groupAcc, signedCents, absoluteCents);
    addToAccumulator(overallAcc, signedCents, absoluteCents);
  }

  const groups = [...groupAccs.keys()]
    .sort(compareCodePoints)
    .map((groupKey) => summarizeGroup(groupKey, groupAccs.get(groupKey)!));

  return {
    model: APPRAISAL_MODEL,
    paidRequests: 0,
    networkRequests: 0,
    rounding: CALIBRATION_ROUNDING_NOTE,
    totalRows: inputRows.length,
    evaluatedRows: results.length,
    excludedRows: exclusions.length,
    rows: results,
    groups,
    overall: summarizeOverall(overallAcc),
    excluded: exclusions,
  };
}

/** Stable JSON representation (2-space indent, trailing newline). */
export function formatCalibrationReportJson(report: CalibrationReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function formatUsdc(value: number): string {
  return value.toFixed(2);
}

function formatNullableUsdc(value: number | null): string {
  return value === null ? "n/a" : formatUsdc(value);
}

/** Stable human-readable representation with explicit exclusions. */
export function formatCalibrationReportText(report: CalibrationReport): string {
  const lines: string[] = [
    "Appraisal pricing calibration report",
    `model: ${report.model}`,
    `rounding: ${report.rounding}`,
    `paid requests: ${report.paidRequests}`,
    `network requests: ${report.networkRequests}`,
    `rows: total=${report.totalRows} evaluated=${report.evaluatedRows} excluded=${report.excludedRows}`,
    "",
    "Evaluated rows:",
  ];

  if (report.rows.length === 0) {
    lines.push("  (none)");
  } else {
    for (const row of report.rows) {
      lines.push(
        `  #${row.index} ${row.id} [${row.group}] expected_usdc=${formatUsdc(row.expectedUsdc)} predicted_usdc=${formatUsdc(row.predictedUsdc)} signed_error_usdc=${formatUsdc(row.signedErrorUsdc)} absolute_error_usdc=${formatUsdc(row.absoluteErrorUsdc)}`,
      );
    }
  }

  lines.push("", "Group summaries:");
  if (report.groups.length === 0) {
    lines.push("  (none)");
  } else {
    for (const summary of report.groups) {
      lines.push(
        `  ${summary.group}: count=${summary.count} mean_signed_error_usdc=${formatUsdc(summary.meanSignedErrorUsdc)} mean_absolute_error_usdc=${formatUsdc(summary.meanAbsoluteErrorUsdc)} max_absolute_error_usdc=${formatUsdc(summary.maxAbsoluteErrorUsdc)} overestimates=${summary.overestimates} underestimates=${summary.underestimates} exact_matches=${summary.exactMatches}`,
      );
    }
  }

  const overall = report.overall;
  lines.push(
    "",
    "Overall:",
    `  count=${overall.count} mean_signed_error_usdc=${formatNullableUsdc(overall.meanSignedErrorUsdc)} mean_absolute_error_usdc=${formatNullableUsdc(overall.meanAbsoluteErrorUsdc)} max_absolute_error_usdc=${formatNullableUsdc(overall.maxAbsoluteErrorUsdc)} overestimates=${overall.overestimates} underestimates=${overall.underestimates} exact_matches=${overall.exactMatches}`,
    "",
    "Excluded rows:",
  );

  if (report.excluded.length === 0) {
    lines.push("  (none)");
  } else {
    for (const exclusion of report.excluded) {
      const idPart = exclusion.id === undefined ? "" : ` ${exclusion.id}`;
      lines.push(
        `  #${exclusion.index}${idPart} ${exclusion.reason}: ${exclusion.message}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
