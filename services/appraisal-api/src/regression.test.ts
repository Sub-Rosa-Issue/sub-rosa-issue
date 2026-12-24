// Copyright (c) 2026 Sub Rosa contributors
// Offline fixture-regression tests.
//
// These tests exercise `runRegression` end to end. The comparison is purely
// offline (`appraise()` only) — no x402 client, no network, no paid endpoint.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { appraise, inputsHash, type AppraisalRequest } from "./appraisal.js";
import { RegressionError, runRegression, regressionToJson, type RegressionResult } from "./regression.js";

function request(itemRef: string, overrides?: Partial<AppraisalRequest>): AppraisalRequest {
  return {
    itemRef,
    basePrice: 100,
    category: "grant",
    attributes: { quality: 80, demand: 60, scarcity: 40, risk: 20 },
    ...overrides,
  };
}

function recordedOutput(req: AppraisalRequest): { itemRef: string; inputsHash: string; fairValue: number; suggestedMaxBid: number } {
  const current = appraise(req);
  return {
    itemRef: req.itemRef,
    inputsHash: inputsHash(req),
    fairValue: current.fairValue,
    suggestedMaxBid: current.suggestedMaxBid,
  };
}

describe("runRegression exact matches", () => {
  test("baseline equal to offline re-appraisal is an exact match, pass, exit 0", () => {
    const req = request("i1");
    const baseline = [recordedOutput(req)];
    const result = runRegression({ requests: [req], baseline });

    assert.equal(result.status, "pass");
    assert.equal(result.exitCode, 0);
    assert.equal(result.counts.totalRequests, 1);
    assert.equal(result.counts.baselineRecords, 1);
    assert.equal(result.counts.exactMatch, 1);
    assert.equal(result.items[0].classification, "exact-match");
    assert.equal(result.items[0].thresholdExceeded, false);
    assert.equal(result.items[0].outputsExactlyEqual, true);
    assert.equal(result.items[0].inputsChanged, false);
    assert.equal(result.items[0].current?.fairValue, baseline[0].fairValue);
  });

  test("threshold metadata and limits are reported", () => {
    const req = request("i1");
    const result = runRegression({ requests: [req], baseline: [recordedOutput(req)] });

    assert.equal(result.thresholds.fairValue, 0.01);
    assert.equal(result.thresholds.suggestedMaxBid, 0.01);
    assert.equal(result.limits.maxRecords, 1000);
    assert.equal(result.limits.receivedRecords, 1);
    assert.equal(result.model, "subrosa-appraisal/v1");
    assert.equal(result.schema, "sub-rosa-appraisal-regression/v1");
  });
});

describe("runRegression threshold boundary", () => {
  test("at-threshold difference passes for fairValue", () => {
    const req = request("i2");
    const current = appraise(req);
    const baseline = [{ ...recordedOutput(req), fairValue: 100 }];
    const diff = Math.abs(current.fairValue - 100) / Math.max(current.fairValue, 100);

    const atThreshold = runRegression({ requests: [req], baseline }, { fairValueThreshold: diff });
    assert.equal(atThreshold.counts.exactMatch, 1);
    assert.equal(atThreshold.items[0].fairValue?.withinThreshold, true);
    assert.equal(atThreshold.status, "pass");
    assert.equal(atThreshold.exitCode, 0);

    const exceeding = runRegression({ requests: [req], baseline }, { fairValueThreshold: diff / 2 });
    assert.equal(exceeding.counts.outputOnlyChange, 1);
    assert.equal(exceeding.items[0].classification, "output-only-change");
    assert.equal(exceeding.items[0].thresholdExceeded, true);
    assert.equal(exceeding.status, "fail");
    assert.equal(exceeding.exitCode, 1);
  });

  test("at-threshold difference passes for suggestedMaxBid", () => {
    const req = request("i3");
    const current = appraise(req);
    const baseline = [{ ...recordedOutput(req), suggestedMaxBid: 50 }];
    const diff = Math.abs(current.suggestedMaxBid - 50) / Math.max(current.suggestedMaxBid, 50);

    const atThreshold = runRegression({ requests: [req], baseline }, { suggestedMaxBidThreshold: diff });
    assert.equal(atThreshold.counts.exactMatch, 1);
    assert.equal(atThreshold.items[0].suggestedMaxBid?.withinThreshold, true);
    assert.equal(atThreshold.status, "pass");

    const exceeding = runRegression({ requests: [req], baseline }, { suggestedMaxBidThreshold: diff / 2 });
    assert.equal(exceeding.counts.outputOnlyChange, 1);
    assert.equal(exceeding.items[0].classification, "output-only-change");
    assert.equal(exceeding.status, "fail");
  });

  test("only one output exceeding its threshold flips output-only-change", () => {
    const req = request("i4");
    const current = appraise(req);
    const baseline = [{ ...recordedOutput(req), fairValue: current.fairValue + 1000, suggestedMaxBid: current.suggestedMaxBid }];

    const result = runRegression({ requests: [req], baseline }, { fairValueThreshold: 0.01, suggestedMaxBidThreshold: 0.01 });
    assert.equal(result.counts.outputOnlyChange, 1);
    assert.equal(result.items[0].fairValue?.withinThreshold, false);
    assert.equal(result.items[0].suggestedMaxBid?.withinThreshold, true);
    assert.equal(result.status, "fail");
  });
});

describe("runRegression changed attributes", () => {
  test("input drift: same itemRef, changed attributes → input-changed", () => {
    const req = request("i5");
    const drifted = request("i5", { attributes: { quality: 90 } });
    const baseline = [recordedOutput(req)];

    assert.notEqual(inputsHash(drifted), inputsHash(req));
    assert.notEqual(appraise(drifted).fairValue, appraise(req).fairValue);

    const result = runRegression({ requests: [drifted], baseline });
    assert.equal(result.counts.inputChanged, 1);
    assert.equal(result.items[0].classification, "input-changed");
    assert.equal(result.items[0].inputsChanged, true);
    assert.equal(result.items[0].current?.fairValue, appraise(drifted).fairValue);
    assert.equal(result.items[0].baseline?.fairValue, appraise(req).fairValue);
    assert.equal(result.status, "fail");
  });

  test("output drift: same inputs, changed outputs → output-only-change", () => {
    const req = request("i6");
    const baseline = [{ ...recordedOutput(req), fairValue: 9999 }];
    const result = runRegression({ requests: [req], baseline });

    assert.equal(result.counts.outputOnlyChange, 1);
    assert.equal(result.items[0].inputsChanged, false);
    assert.equal(result.items[0].classification, "output-only-change");
    assert.equal(result.items[0].outputsExactlyEqual, false);
  });
});

describe("runRegression duplicates", () => {
  test("duplicate request itemRefs are both reported, none silently lost", () => {
    const req = request("i7");
    const dup = request("i7", { basePrice: 250 });
    const baseline = [recordedOutput(req)];

    const result = runRegression({ requests: [req, dup], baseline });

    assert.equal(result.counts.totalRequests, 2);
    assert.equal(result.counts.duplicates, 1);
    assert.equal(result.duplicates.length, 1);
    assert.equal(result.duplicates[0].source, "requests");
    assert.equal(result.duplicates[0].firstSeen, "i7");
    // Both occurrences appear in items; neither is silently dropped.
    assert.equal(result.items.filter((i) => i.classification === "duplicate").length, 1);
    assert.equal(result.items.filter((i) => i.itemRef === "i7").length, 2);
    assert.equal(result.status, "fail");
    assert.equal(result.exitCode, 1);
  });

  test("identical repeat requests are duplicates", () => {
    const req = request("i8");
    const result = runRegression({ requests: [req, req], baseline: [] });

    assert.equal(result.counts.duplicates, 1);
    assert.equal(result.counts.missingFromBaseline, 1);
    assert.equal(result.items.filter((i) => i.itemRef === "i8").length, 2);
  });

  test("duplicate baseline records are reported; first occurrence is used for matching", () => {
    const req = request("i9");
    const recorded = recordedOutput(req);
    const result = runRegression({
      requests: [req],
      baseline: [recorded, { ...recorded, fairValue: 9999 }],
    });

    assert.equal(result.counts.duplicates, 1);
    assert.equal(result.duplicates[0].source, "baseline");
    assert.equal(result.counts.exactMatch, 1);
    assert.equal(result.status, "fail");
  });
});

describe("runRegression missing items", () => {
  test("request without baseline record is missing-from-baseline", () => {
    const req = request("i10");
    const result = runRegression({ requests: [req], baseline: [] });

    assert.equal(result.counts.missingFromBaseline, 1);
    assert.equal(result.counts.missingFromRequests, 0);
    assert.deepEqual(result.missing.inRequestsNotBaseline, ["i10"]);
    assert.deepEqual(result.missing.inBaselineNotRequests, []);
    assert.equal(result.items[0].classification, "missing-from-baseline");
    assert.equal(result.items[0].baseline, undefined);
    assert.equal(result.items[0].current?.itemRef, "i10");
    assert.equal(result.status, "fail");
  });

  test("baseline record without request is missing-from-requests", () => {
    const ghost = request("ghost");
    const result = runRegression({ requests: [], baseline: [recordedOutput(ghost)] });

    assert.equal(result.counts.missingFromBaseline, 0);
    assert.equal(result.counts.missingFromRequests, 1);
    assert.deepEqual(result.missing.inBaselineNotRequests, ["ghost"]);
    assert.deepEqual(result.missing.inRequestsNotBaseline, []);
    assert.equal(result.items[0].classification, "missing-from-requests");
    assert.equal(result.items[0].source, "baseline");
    assert.equal(result.items[0].current, undefined);
    assert.equal(result.status, "fail");
  });

  test("both directions reported together", () => {
    const req = request("i11");
    const ghost = request("ghost-2");
    const result = runRegression({ requests: [req], baseline: [recordedOutput(ghost)] });

    assert.equal(result.counts.missingFromBaseline, 1);
    assert.equal(result.counts.missingFromRequests, 1);
    assert.deepEqual(result.missing.inBaselineNotRequests, ["ghost-2"]);
    assert.deepEqual(result.missing.inRequestsNotBaseline, ["i11"]);
    assert.equal(result.status, "fail");
  });
});

describe("runRegression bounded request set", () => {
  test("oversized request set fails with a clear error", () => {
    const req = request("i12");
    assert.throws(
      () => runRegression({ requests: [req, req, req], baseline: [] }, { maxRecords: 2 }),
      (err) => {
        assert.ok(err instanceof RegressionError);
        assert.match(err.message, /maxRecords/);
        assert.match(err.message, /3 records > maxRecords 2/);
        return true;
      },
    );
  });

  test("request set exactly at the bound is accepted", () => {
    const req = request("i13");
    const result = runRegression({ requests: [req, request("i14")], baseline: [] }, { maxRecords: 2 });
    assert.equal(result.limits.maxRecords, 2);
    assert.equal(result.limits.receivedRecords, 2);
  });

  test("default maxRecords is 1000", () => {
    const many = Array.from({ length: 1000 }, (_, i) => request(`i${i}`));
    const result = runRegression({ requests: many, baseline: [] });
    assert.equal(result.limits.maxRecords, 1000);
    assert.equal(result.limits.receivedRecords, 1000);
    assert.equal(result.counts.missingFromBaseline, 1000);
  });
});

describe("runRegression option validation", () => {
  const req = request("i15");

  test("rejects invalid fairValueThreshold", () => {
    for (const bad of [-1, NaN, Infinity, "0.1"]) {
      assert.throws(
        () => runRegression({ requests: [req], baseline: [] }, { fairValueThreshold: bad as unknown as number }),
        RegressionError,
      );
    }
  });

  test("rejects invalid suggestedMaxBidThreshold", () => {
    for (const bad of [-0.5, Infinity]) {
      assert.throws(
        () => runRegression({ requests: [req], baseline: [] }, { suggestedMaxBidThreshold: bad as unknown as number }),
        RegressionError,
      );
    }
  });

  test("zero is a valid threshold", () => {
    const result = runRegression({ requests: [req], baseline: [recordedOutput(req)] }, { fairValueThreshold: 0, suggestedMaxBidThreshold: 0 });
    assert.equal(result.counts.exactMatch, 1);
  });
});

describe("runRegression determinism", () => {
  test("JSON summary is byte-identical across runs", () => {
    const req = request("i16");
    const baseline = [recordedOutput(req)];
    const a = regressionToJson(runRegression({ requests: [req], baseline }));
    const b = regressionToJson(runRegression({ requests: [req], baseline }));
    assert.equal(a, b);

    const reparsed = regressionToJson(JSON.parse(a) as RegressionResult);
    assert.equal(reparsed, a);
  });

  test("object keys are sorted alphabetically", () => {
    const req = request("i17");
    const json = regressionToJson(runRegression({ requests: [req], baseline: [recordedOutput(req)] }));
    const firstKeys = Object.keys(JSON.parse(json));
    assert.deepEqual(firstKeys, [...firstKeys].sort());
  });

  test("items are deterministically ordered", () => {
    const reqA = request("zeta");
    const reqB = request("alpha");
    const baseline = [recordedOutput(reqA), recordedOutput(reqB)];
    const result = runRegression({ requests: [reqB, reqA], baseline });

    assert.deepEqual(result.items.map((i) => i.itemRef), ["alpha", "zeta"]);
  });
});

describe("runRegression is fully offline", () => {
  test("zero calls to any paid endpoint (fetch never invoked)", () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    (globalThis as { fetch: unknown }).fetch = ((() => {
      fetchCalls += 1;
      throw new Error("paid endpoint must not be called");
    }) as never);

    try {
      const req = request("i18");
      const baseline = [recordedOutput(req)];
      const result = runRegression({ requests: [req], baseline });

      assert.equal(fetchCalls, 0);
      assert.equal(result.status, "pass");
      assert.equal(result.exitCode, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("baseline comparison never touches the network", () => {
    const originalFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = (() => {
      throw new Error("no network");
    }) as never;

    try {
      const req = request("i19");
      const drifted = request("i19", { attributes: { risk: 90 } });
      const baseline = [recordedOutput(req)];
      const result = runRegression({ requests: [drifted], baseline });

      assert.equal(result.counts.inputChanged, 1);
      assert.equal(result.status, "fail");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
