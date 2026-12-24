// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  evaluatePreflightBudget,
  type PreflightBudgetSource,
} from "./preflight-budget.js";

function source(
  overrides: Partial<PreflightBudgetSource> = {},
): PreflightBudgetSource {
  return {
    operation: "commit",
    ok: true,
    // 200 stroops inclusion fee plus the 24,500 stroops resource fee.
    fee: { transactionFee: 24_700, minResourceFee: 24_500n },
    resources: {
      instructions: 150_000,
      readOnlyEntries: 8,
      readWriteEntries: 1,
    },
    ...overrides,
  };
}

function lineFor(
  report: ReturnType<typeof evaluatePreflightBudget>,
  resource: string,
) {
  const found = report.lines.find((line) => line.resource === resource);
  assert.ok(found, `missing ${resource} line`);
  return found;
}

describe("evaluatePreflightBudget", () => {
  it("uses exact thresholds: equal values are at threshold, not over budget", () => {
    const report = evaluatePreflightBudget(source(), {
      transactionFeeStroops: 24_700n,
      minResourceFeeStroops: 24_500n,
      totalFeeStroops: 24_700n,
      instructions: 150_000,
      readOnlyEntries: 8,
      readWriteEntries: 1,
    });

    assert.equal(report.operation, "commit");
    assert.equal(report.preflightOk, true);
    assert.equal(report.withinBudget, true);
    assert.equal(report.complete, true);
    assert.deepEqual(report.missingMeasurements, []);
    assert.deepEqual(report.violations, []);

    for (const line of report.lines) {
      assert.equal(line.reason, "at_threshold", line.resource);
      assert.ok(
        line.headroom === 0n || line.headroom === 0,
        `${line.resource} headroom should be zero`,
      );
    }
  });

  it("keeps fees above Number.MAX_SAFE_INTEGER exact", () => {
    const minResourceFee = 9_007_199_254_740_993n;
    const total = minResourceFee + 200n;

    const report = evaluatePreflightBudget(
      source({ fee: { transactionFee: total as unknown as number, minResourceFee } }),
      {
        minResourceFeeStroops: minResourceFee,
        totalFeeStroops: total + 1n,
      },
    );

    const min = lineFor(report, "min_resource_fee");
    assert.equal(min.observed, minResourceFee);
    assert.equal(min.threshold, minResourceFee);
    assert.equal(min.headroom, 0n);
    assert.equal(min.reason, "at_threshold");

    const totalLine = lineFor(report, "total_fee");
    assert.equal(totalLine.observed, total);
    assert.equal(totalLine.headroom, 1n);
    assert.equal(totalLine.reason, "within_budget");
    assert.equal(report.withinBudget, true);
  });

  it("does not count the resource fee twice in the total", () => {
    const report = evaluatePreflightBudget(source(), { totalFeeStroops: 25_000n });
    const total = lineFor(report, "total_fee");
    assert.equal(total.observed, 24_700n);
    assert.equal(total.headroom, 300n);
    assert.equal(report.withinBudget, true);
  });

  it("distinguishes a missing counter from a measured zero", () => {
    const missing = evaluatePreflightBudget(
      source({ resources: undefined }),
      { instructions: 1_000 },
    );
    const missingLine = lineFor(missing, "instructions");
    assert.equal(missingLine.observed, null);
    assert.equal(missingLine.reason, "measurement_missing");
    assert.equal(missingLine.headroom, null);
    assert.ok(missing.missingMeasurements.includes("instructions"));
    assert.equal(missing.complete, false);
    assert.equal(missing.withinBudget, false);

    const zero = evaluatePreflightBudget(
      source({
        resources: {
          instructions: 0,
          readOnlyEntries: 0,
          readWriteEntries: 0,
        },
      }),
      { instructions: 0, readOnlyEntries: 0, readWriteEntries: 0 },
    );
    const zeroLine = lineFor(zero, "instructions");
    assert.equal(zeroLine.observed, 0);
    assert.equal(zeroLine.reason, "at_threshold");
    assert.equal(zeroLine.headroom, 0);
    assert.deepEqual(zero.missingMeasurements, []);
    assert.equal(zero.complete, true);
    assert.equal(zero.withinBudget, true);
  });

  it("reports an over-budget counter with negative headroom", () => {
    const report = evaluatePreflightBudget(source(), {
      instructions: 149_999,
    });
    const line = lineFor(report, "instructions");
    assert.equal(line.observed, 150_000);
    assert.equal(line.threshold, 149_999);
    assert.equal(line.headroom, -1);
    assert.equal(line.reason, "exceeds_budget");
    assert.equal(report.withinBudget, false);
    assert.deepEqual(
      report.violations.map((item) => item.resource),
      ["instructions"],
    );
  });

  it("flags fractional observed values as inconsistent units", () => {
    const report = evaluatePreflightBudget(
      source({
        fee: { transactionFee: 1.5 as unknown as number, minResourceFee: 24_500n },
        resources: {
          instructions: 1.5 as unknown as number,
          readOnlyEntries: 8,
          readWriteEntries: 1,
        },
      }),
      { transactionFeeStroops: 10n, instructions: 10 },
    );

    assert.equal(lineFor(report, "transaction_fee").reason, "inconsistent_unit");
    assert.equal(lineFor(report, "total_fee").reason, "inconsistent_unit");
    assert.equal(lineFor(report, "instructions").reason, "inconsistent_unit");
    assert.equal(report.complete, false);
    assert.equal(report.withinBudget, false);
  });

  it("flags a fractional threshold as invalid rather than comparing it", () => {
    const report = evaluatePreflightBudget(source(), {
      transactionFeeStroops: 1.5,
    });
    const line = lineFor(report, "transaction_fee");
    assert.equal(line.observed, 24_700n);
    assert.equal(line.threshold, null);
    assert.equal(line.headroom, null);
    assert.equal(line.reason, "invalid_threshold");
    assert.equal(report.withinBudget, false);
  });

  it("reports observations without a threshold and never mutates the preflight", () => {
    const input = source();
    const snapshot = structuredClone(input);

    const report = evaluatePreflightBudget(input);

    assert.equal(report.withinBudget, true);
    assert.equal(lineFor(report, "transaction_fee").reason, "no_threshold");
    assert.equal(lineFor(report, "transaction_fee").headroom, null);
    assert.deepEqual(input, snapshot);
  });

  it("reports a failed preflight without submitting anything", () => {
    const report = evaluatePreflightBudget(
      source({ ok: false, resources: undefined }),
      { transactionFeeStroops: 100n },
    );

    assert.equal(report.preflightOk, false);
    assert.equal(lineFor(report, "transaction_fee").reason, "exceeds_budget");
    assert.equal(lineFor(report, "instructions").observed, null);
  });

  it("never touches the network", () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls += 1;
      throw new Error("network access is not allowed");
    }) as typeof fetch;

    try {
      const report = evaluatePreflightBudget(source(), {
        totalFeeStroops: 30_000n,
      });
      assert.equal(report.lines.length, 6);
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
