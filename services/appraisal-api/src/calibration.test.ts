// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { APPRAISAL_MODEL, appraise, parseAppraisalRequest } from "./appraisal.js";
import {
  CALIBRATION_ROUNDING_NOTE,
  CalibrationInputError,
  MAX_CALIBRATION_ROWS,
  MAX_EXPECTED_USDC,
  buildCalibrationReport,
  formatCalibrationReportJson,
  formatCalibrationReportText,
} from "./calibration.js";

const here = dirname(fileURLToPath(import.meta.url));

const grantRequest = {
  itemRef: "sub-rosa://grant/42",
  basePrice: 100,
  category: "grant",
  attributes: { quality: 80, demand: 60, scarcity: 40, risk: 20 },
};

function reportWith(rows: unknown[]) {
  return buildCalibrationReport({ rows });
}

test("matching expected value yields zero signed and absolute error", () => {
  const predicted = appraise(parseAppraisalRequest(grantRequest)).fairValue;
  const report = reportWith([
    { id: "match", expected: predicted, request: grantRequest },
  ]);

  assert.equal(report.evaluatedRows, 1);
  assert.equal(report.excludedRows, 0);
  const row = report.rows[0];
  assert.equal(row.expectedUsdc, 121.42);
  assert.equal(row.predictedUsdc, 121.42);
  assert.equal(row.signedErrorUsdc, 0);
  assert.equal(row.absoluteErrorUsdc, 0);
  assert.equal(row.model, APPRAISAL_MODEL);
  assert.equal(report.overall.exactMatches, 1);
  assert.equal(report.overall.overestimates, 0);
  assert.equal(report.overall.underestimates, 0);
});

test("signed error sign shows overestimate and underestimate", () => {
  const predicted = appraise(parseAppraisalRequest(grantRequest)).fairValue;
  const report = reportWith([
    { id: "over", group: "g", expected: predicted - 10, request: grantRequest },
    { id: "under", group: "g", expected: predicted + 5.5, request: grantRequest },
  ]);

  assert.equal(report.rows[0].signedErrorUsdc, 10);
  assert.equal(report.rows[0].absoluteErrorUsdc, 10);
  assert.equal(report.rows[1].signedErrorUsdc, -5.5);
  assert.equal(report.rows[1].absoluteErrorUsdc, 5.5);
  const group = report.groups[0];
  assert.equal(group.overestimates, 1);
  assert.equal(group.underestimates, 1);
  assert.equal(group.exactMatches, 0);
  // Mean signed error: (10 + -5.5) / 2 = 2.25 USDC.
  assert.equal(group.meanSignedErrorUsdc, 2.25);
  // Mean absolute error: (10 + 5.5) / 2 = 7.75 USDC.
  assert.equal(group.meanAbsoluteErrorUsdc, 7.75);
  assert.equal(group.maxAbsoluteErrorUsdc, 10);
});

test("zero expectations are valid and never divide by zero", () => {
  const predicted = appraise(parseAppraisalRequest(grantRequest)).fairValue;
  const report = reportWith([
    { id: "zero", group: "zero", expected: 0, request: grantRequest },
  ]);

  assert.equal(report.evaluatedRows, 1);
  assert.equal(report.excludedRows, 0);
  const row = report.rows[0];
  assert.equal(row.expectedUsdc, 0);
  assert.equal(row.predictedUsdc, predicted);
  assert.equal(row.signedErrorUsdc, predicted);
  assert.equal(row.absoluteErrorUsdc, predicted);
  assert.equal(report.groups[0].meanAbsoluteErrorUsdc, predicted);
  assert.ok(Number.isFinite(report.overall.meanAbsoluteErrorUsdc));
  assert.equal(Object.is(row.expectedUsdc, -0), false);
});

test("outliers dominate max and mean absolute error while means round half away from zero", () => {
  const predicted = appraise(parseAppraisalRequest(grantRequest)).fairValue;
  const report = reportWith([
    { id: "near", group: "set", expected: predicted + 0.01, request: grantRequest },
    { id: "outlier", group: "set", expected: 0, request: grantRequest },
  ]);

  const outlier = report.rows[1];
  assert.equal(outlier.absoluteErrorUsdc, predicted);
  const group = report.groups[0];
  assert.equal(group.count, 2);
  assert.equal(group.maxAbsoluteErrorUsdc, predicted);
  // Mean signed: (-0.01 + 121.42) / 2 = 60.705 -> rounds away from zero to 60.71.
  assert.equal(group.meanSignedErrorUsdc, 60.71);
  // Mean absolute: (0.01 + 121.42) / 2 = 60.715 -> 60.72.
  assert.equal(group.meanAbsoluteErrorUsdc, 60.72);
  // Negative tie rounds away from zero too: (-0.01 + -0.02) / 2 = -0.015 -> -0.02.
  const negativeTie = reportWith([
    { id: "a", group: "tie", expected: predicted + 0.01, request: grantRequest },
    { id: "b", group: "tie", expected: predicted + 0.02, request: grantRequest },
  ]);
  assert.equal(negativeTie.groups[0].meanSignedErrorUsdc, -0.02);
  assert.equal(negativeTie.groups[0].meanAbsoluteErrorUsdc, 0.02);
});

test("malformed rows are explicitly excluded without failing valid rows", () => {
  const predicted = appraise(parseAppraisalRequest(grantRequest)).fairValue;
  const report = reportWith([
    null,
    { id: "extra", expected: 1, request: grantRequest, note: "unexpected" },
    { id: "", expected: 1, request: grantRequest },
    { id: "bad-expected-type", expected: "1", request: grantRequest },
    { id: "negative-expected", expected: -1, request: grantRequest },
    { id: "huge-expected", expected: MAX_EXPECTED_USDC + 1, request: grantRequest },
    { id: "bad-group", group: "x".repeat(65), expected: 1, request: grantRequest },
    {
      id: "bad-request",
      expected: 1,
      request: { itemRef: "x", basePrice: 0 },
    },
    { id: "huge-base", expected: 1, request: { itemRef: "x", basePrice: 1e300 } },
    { id: "ok", expected: predicted, request: grantRequest },
  ]);

  assert.equal(report.totalRows, 10);
  assert.equal(report.evaluatedRows, 1);
  assert.equal(report.excludedRows, 9);
  assert.equal(report.rows[0].id, "ok");
  assert.equal(report.rows[0].index, 9);
  assert.deepEqual(
    report.excluded.map((entry) => [entry.index, entry.reason]),
    [
      [0, "row_not_object"],
      [1, "unknown_field"],
      [2, "invalid_id"],
      [3, "invalid_expected"],
      [4, "invalid_expected"],
      [5, "invalid_expected"],
      [6, "invalid_group"],
      [7, "invalid_request"],
      [8, "out_of_range"],
    ],
  );
  assert.equal(report.excluded[3].id, "bad-expected-type");
  assert.equal(report.excluded[7].message, "request: basePrice must be a finite number > 0");
});

test("row limit is bounded and extra rows are explicitly excluded", () => {
  const rows = Array.from({ length: MAX_CALIBRATION_ROWS + 2 }, (_, i) => ({
    id: `row-${i}`,
    expected: 121.42,
    request: grantRequest,
  }));
  const report = buildCalibrationReport({ rows });

  assert.equal(report.totalRows, MAX_CALIBRATION_ROWS + 2);
  assert.equal(report.evaluatedRows, MAX_CALIBRATION_ROWS);
  assert.equal(report.excludedRows, 2);
  assert.deepEqual(
    report.excluded.map((entry) => [entry.index, entry.reason]),
    [
      [MAX_CALIBRATION_ROWS, "row_limit_exceeded"],
      [MAX_CALIBRATION_ROWS + 1, "row_limit_exceeded"],
    ],
  );
  assert.equal(report.evaluatedRows + report.excludedRows, report.totalRows);
});

test("dataset envelope rejects non-objects and unknown top-level fields", () => {
  assert.throws(() => buildCalibrationReport(null), CalibrationInputError);
  assert.throws(() => buildCalibrationReport([]), CalibrationInputError);
  assert.throws(() => buildCalibrationReport({}), CalibrationInputError);
  assert.throws(() => buildCalibrationReport({ rows: {} }), CalibrationInputError);
  assert.throws(
    () => buildCalibrationReport({ rows: [], metadata: "nope" }),
    CalibrationInputError,
  );
});

test("grouping is deterministic: code-point sorted groups and stable row order", () => {
  const predicted = appraise(parseAppraisalRequest(grantRequest)).fairValue;
  const rows = [
    { id: "z-1", group: "Zeta", expected: predicted, request: grantRequest },
    { id: "a-1", group: "alpha", expected: predicted + 1, request: grantRequest },
    { id: "z-2", group: "Zeta", expected: predicted + 2, request: grantRequest },
    {
      id: "default",
      expected: predicted,
      request: { itemRef: "sub-rosa://none/1", basePrice: 100 },
    },
    { id: "category-default", expected: predicted, request: { ...grantRequest, category: "spectrum" } },
  ];

  const first = buildCalibrationReport({ rows });
  const second = buildCalibrationReport({ rows });
  assert.deepEqual(
    first.groups.map((group) => group.group),
    ["Zeta", "alpha", "spectrum", "uncategorized"],
  );
  assert.deepEqual(first.groups, second.groups);
  assert.deepEqual(first.rows, second.rows);
  assert.equal(formatCalibrationReportJson(first), formatCalibrationReportJson(second));
  assert.equal(formatCalibrationReportText(first), formatCalibrationReportText(second));
  assert.equal(first.rows[0].id, "z-1");
  assert.equal(first.rows[3].group, "uncategorized");
  assert.equal(first.rows[4].group, "spectrum");
});

test("text and JSON outputs include exclusions, rounding rule, and zero paid requests", () => {
  const samplePath = resolve(here, "fixtures/calibration-sample.json");
  const raw = JSON.parse(readFileSync(samplePath, "utf8"));
  const report = buildCalibrationReport(raw);

  assert.equal(report.paidRequests, 0);
  assert.equal(report.networkRequests, 0);
  assert.equal(report.rounding, CALIBRATION_ROUNDING_NOTE);
  assert.equal(report.totalRows, 4);
  assert.equal(report.evaluatedRows, 3);
  assert.equal(report.excludedRows, 1);
  assert.equal(report.excluded[0].id, "bad-base-price");

  const json = formatCalibrationReportJson(report);
  assert.ok(json.endsWith("\n"));
  assert.deepEqual(JSON.parse(json), report);
  assert.match(json, /"paidRequests": 0/);
  assert.match(json, /"excluded"/);

  const text = formatCalibrationReportText(report);
  assert.match(text, /paid requests: 0/);
  assert.match(text, /network requests: 0/);
  assert.match(text, /Excluded rows:/);
  assert.match(text, /#3 bad-base-price invalid_request:/);
  assert.match(text, /rounding: amounts in USDC at 0\.01 precision/);
});

test("empty datasets produce an explicit empty report", () => {
  const report = buildCalibrationReport({ rows: [] });
  assert.equal(report.evaluatedRows, 0);
  assert.equal(report.overall.meanSignedErrorUsdc, null);
  assert.equal(report.overall.meanAbsoluteErrorUsdc, null);
  assert.equal(report.overall.maxAbsoluteErrorUsdc, null);
  const text = formatCalibrationReportText(report);
  assert.match(text, /Evaluated rows:\n  \(none\)/);
  assert.match(text, /Excluded rows:\n  \(none\)/);
  assert.match(text, /mean_signed_error_usdc=n\/a/);
});
