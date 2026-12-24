// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import { previewBiddingSchedule, type SessionMandate } from "./mandate.js";

function baseMandate(overrides: Partial<SessionMandate> = {}): SessionMandate {
  return {
    version: 1,
    principal: "GPRINCIPAL",
    sessionKey: "GSESSION",
    contractId: "CTEST",
    roundId: "1",
    itemRef: "item-1",
    basePriceUsdc: 100,
    maxBidStroops: "1000000000",
    maxEscrowStroops: "1000000000",
    maxAppraisalSpendStroops: "10000000",
    appraisalPriceStroops: "10000000",
    commitDeadline: 1000,
    issuedAt: 0,
    expiresAt: 1000,
    signature: "",
    ...overrides,
  };
}

test("previewBiddingSchedule: safe schedule has positive slack and fits", () => {
  const mandate = baseMandate({ issuedAt: 0, commitDeadline: 1000, expiresAt: 1000 });
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds: 0,
    estimatedAppraisalSeconds: 20,
    estimatedCommitPrepSeconds: 10,
  });

  assert.equal(preview.fits, true);
  assert.deepEqual(preview.diagnostics, []);
  assert.equal(preview.earliestDeadline, 1000);
  assert.equal(preview.stages[0].slackSeconds, 980);
  assert.equal(preview.stages[1].slackSeconds, 970);
});

test("previewBiddingSchedule: a stage ending exactly at expiry still fits (zero slack is not a shortfall)", () => {
  const mandate = baseMandate({ issuedAt: 0, commitDeadline: 30, expiresAt: 30 });
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds: 0,
    estimatedAppraisalSeconds: 20,
    estimatedCommitPrepSeconds: 10,
  });

  assert.equal(preview.fits, true);
  assert.deepEqual(preview.diagnostics, []);
  assert.equal(preview.stages[1].slackSeconds, 0);
});

test("previewBiddingSchedule: an earlier commit cutoff than mandate expiry is the binding deadline", () => {
  const mandate = baseMandate({ issuedAt: 0, commitDeadline: 15, expiresAt: 600 });
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds: 0,
    estimatedAppraisalSeconds: 20,
    estimatedCommitPrepSeconds: 10,
  });

  assert.equal(preview.earliestDeadline, 15);
  assert.equal(preview.earliestDeadlineField, "commitDeadline");
  assert.equal(preview.fits, false);
  assert.ok(preview.diagnostics.includes("INSUFFICIENT_TIME"));
  // Appraisal alone (20s) already overruns the 15s cutoff.
  assert.equal(preview.stages[0].slackSeconds, -5);
});

test("previewBiddingSchedule: a not-yet-valid session is flagged even if the schedule would otherwise fit", () => {
  const mandate = baseMandate({ issuedAt: 100, commitDeadline: 400, expiresAt: 700 });
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds: 0,
    estimatedAppraisalSeconds: 20,
    estimatedCommitPrepSeconds: 10,
  });

  assert.equal(preview.fits, false);
  assert.ok(preview.diagnostics.includes("MANDATE_NOT_YET_VALID"));
});

test("previewBiddingSchedule: an expired mandate is flagged", () => {
  const mandate = baseMandate({ issuedAt: 0, commitDeadline: 50, expiresAt: 50 });
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds: 100,
    estimatedAppraisalSeconds: 5,
    estimatedCommitPrepSeconds: 5,
  });

  assert.equal(preview.fits, false);
  assert.ok(preview.diagnostics.includes("MANDATE_EXPIRED"));
  assert.ok(preview.diagnostics.includes("INSUFFICIENT_TIME"));
});

test("previewBiddingSchedule: invalid durations are rejected without computing stages", () => {
  const mandate = baseMandate();
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds: 0,
    estimatedAppraisalSeconds: -5,
    estimatedCommitPrepSeconds: 10,
  });

  assert.equal(preview.fits, false);
  assert.deepEqual(preview.diagnostics, ["INVALID_DURATION"]);
  assert.deepEqual(preview.stages, []);
});
