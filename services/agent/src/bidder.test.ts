// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import { Keypair } from "@stellar/stellar-sdk";

import {
  bidFromAppraisal,
  createSessionMandate,
  remainingAppraisalSpend,
  usdcToStroops,
} from "./mandate.js";
import { createFakeTime } from "@sub-rosa/time";

test("two agents with different appraisal inputs produce different bid sizes under same cap", () => {
  const { clock } = createFakeTime(1_700_000_000_000);
  const common = {
    contractId: "CCONTRACT123456789012345678901234567890123456789012345678901234",
    roundId: 7n,
    itemRef: "sub-rosa://rfp/x",
    basePriceUsdc: 500,
    category: "spectrum" as const,
    maxBidStroops: usdcToStroops(200),
    maxEscrowStroops: usdcToStroops(200),
    maxAppraisalSpendStroops: usdcToStroops(1),
    appraisalPriceStroops: usdcToStroops(0.1),
    commitDeadline: clock.nowSeconds() + 3600,
    clock,
  };

  // Suggested max bids (USDC) that stay under the shared cap and differ.
  const strongSuggested = 75;
  const weakSuggested = 35;

  const m1 = createSessionMandate({ ...common, principalSecret: Keypair.random().secret() }).mandate;
  const m2 = createSessionMandate({ ...common, principalSecret: Keypair.random().secret() }).mandate;

  const b1 = bidFromAppraisal(strongSuggested, m1);
  const b2 = bidFromAppraisal(weakSuggested, m2);
  assert.ok(b1.bidValue > b2.bidValue);
  assert.ok(b1.bidValue <= usdcToStroops(200));
  assert.ok(b2.bidValue <= usdcToStroops(200));
});

import {
  previewMandateScenarios,
  runBidderAgent,
  type BidderDependencies,
  type BidderAgentConfig,
} from "./bidder.js";
import type { Round } from "@sub-rosa/sdk";
import { APPRAISAL_MODEL } from "@sub-rosa/appraisal-api";
import { createAppraisalLatencyReducer, summarizeAppraisalLatency } from "./bidder.js";

function bidderFixture() {
  const { clock } = createFakeTime(1_700_000_000_000);
  const now = clock.nowSeconds();
  const { mandate, sessionSecret } = createSessionMandate({
    principalSecret: Keypair.random().secret(), contractId: "C".repeat(56),
    roundId: 7n, itemRef: "sub-rosa://test", basePriceUsdc: 100, category: "rfp",
    maxBidStroops: usdcToStroops(200), maxEscrowStroops: usdcToStroops(200),
    maxAppraisalSpendStroops: usdcToStroops(1), appraisalPriceStroops: usdcToStroops(0.1),
    commitDeadline: now + 3600, clock,
  });
  const config: BidderAgentConfig = {
    mandate, sessionSecret, clock, rpcUrl: "https://rpc.invalid", networkPassphrase: "test",
    appraisalUrl: "https://appraisal.invalid", auditorPubkey: new Uint8Array(96).fill(7),
    revealRound: 123, attributes: {},
  };
  const round = {
    status: { tag: "Open", values: undefined }, commit_deadline: BigInt(now + 10),
    reveal_round: 123n, auditor_pubkey: Buffer.from(config.auditorPubkey),
  } as Round;
  const calls = { paid: 0, sealed: 0, committed: 0 };
  let duringPayment = () => {};
  let duringSeal = () => {};
  const deps: BidderDependencies = {
    createClient: () => ({ getRound: async () => round, commit: async () => { calls.committed++; } }),
    createPaidFetch: () => async <T>() => {
      calls.paid++; duringPayment();
      return { status: 200, body: { appraisal: {
        model: APPRAISAL_MODEL, itemRef: mandate.itemRef, inputsHash: "hash",
        fairValue: 50, low: 40, high: 60, confidence: 0.8, suggestedMaxBid: 50, rationale: [],
      } } as T };
    },
    sealBid: async ({ round: revealRound, auditorPublicKey }) => {
      calls.sealed++; duringSeal();
      assert.equal(revealRound, 123);
      assert.deepEqual(auditorPublicKey, new Uint8Array(round.auditor_pubkey));
      return { commitment: new Uint8Array(32), ciphertext: new Uint8Array(4), auditorBlob: new Uint8Array(4), sealRound: 123 };
    },
  };
  return { config, round, calls, deps, clock,
    onPayment(fn: () => void) { duringPayment = fn; },
    onSeal(fn: () => void) { duringSeal = fn; },
  };
}

for (const [name, change, diagnostic] of [
  ["reveal round mismatch", (f: ReturnType<typeof bidderFixture>) => { f.config.revealRound++; }, /reveal round mismatch/],
  ["auditor byte mismatch", (f: ReturnType<typeof bidderFixture>) => { f.config.auditorPubkey[0]++; }, /auditor public key mismatch/],
  ["auditor length mismatch", (f: ReturnType<typeof bidderFixture>) => { f.config.auditorPubkey = new Uint8Array(95); }, /auditor public key mismatch/],
  ["closed status", (f: ReturnType<typeof bidderFixture>) => { f.round.status = { tag: "Revealing", values: undefined }; }, /not open/],
  ["at deadline", (f: ReturnType<typeof bidderFixture>) => { f.round.commit_deadline = BigInt(f.clock.nowSeconds()); }, /deadline/],
  ["past deadline", (f: ReturnType<typeof bidderFixture>) => { f.round.commit_deadline = BigInt(f.clock.nowSeconds() - 1); }, /deadline/],
  ["unsafe authoritative round", (f: ReturnType<typeof bidderFixture>) => { f.round.reveal_round = 9007199254740993n; }, /safe integer/],
] as const) {
  test(`${name} fails before payment, sealing or commit`, async () => {
    const f = bidderFixture(); change(f);
    await assert.rejects(runBidderAgent(f.config, f.deps), diagnostic);
    assert.deepEqual(f.calls, { paid: 0, sealed: 0, committed: 0 });
  });
}
for (const invalid of [NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid supplied reveal round ${invalid} fails before payment`, async () => {
    const f = bidderFixture(); f.config.revealRound = invalid;
    await assert.rejects(runBidderAgent(f.config, f.deps), /safe integer/);
    assert.deepEqual(f.calls, { paid: 0, sealed: 0, committed: 0 });
  });
}
test("window expiring during appraisal prevents sealing and commit", async () => {
  const f = bidderFixture(); f.onPayment(() => f.clock.advance(10_000));
  await assert.rejects(runBidderAgent(f.config, f.deps), /deadline/);
  assert.deepEqual(f.calls, { paid: 1, sealed: 0, committed: 0 });
});
test("window expiring during sealing prevents commit", async () => {
  const f = bidderFixture(); f.onSeal(() => f.clock.advance(10_000));
  await assert.rejects(runBidderAgent(f.config, f.deps), /deadline/);
  assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 0 });
});
test("status closing during appraisal prevents commit", async () => {
  const f = bidderFixture(); f.onPayment(() => { f.round.status = { tag: "Revealing", values: undefined }; });
  await assert.rejects(runBidderAgent(f.config, f.deps), /not open/);
  assert.equal(f.calls.committed, 0);
});
test("matching inputs within the window retain successful bidder flow", async () => {
  const f = bidderFixture(); const result = await runBidderAgent(f.config, f.deps);
  assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
  assert.equal(result.bidder, f.config.mandate.sessionKey);
  assert.equal(result.bidValue, usdcToStroops(50));
});

test("mandate preview reports exact independent scenario constraints", () => {
  const { clock } = createFakeTime(1_700_000_000_000);
  const now = clock.nowSeconds();
  const { mandate } = createSessionMandate({
    principalSecret: Keypair.random().secret(),
    contractId: "C".repeat(56),
    roundId: 7n,
    itemRef: "sub-rosa://preview",
    basePriceUsdc: 100,
    maxBidStroops: usdcToStroops(100),
    maxEscrowStroops: usdcToStroops(120),
    maxAppraisalSpendStroops: usdcToStroops(1),
    appraisalPriceStroops: usdcToStroops(0.1),
    commitDeadline: now + 3600,
    clock,
  });

  const preview = previewMandateScenarios({
    mandate,
    now,
    spentSoFarStroops: usdcToStroops(0.4),
    appraisalResults: [
      { label: "below", suggestedMaxBid: 99.9999999 },
      { label: "at", suggestedMaxBid: 100 },
      { label: "above", suggestedMaxBid: 100.0000001 },
    ],
  });

  assert.equal(preview[0].proposedBidStroops, usdcToStroops(99.9999999));
  assert.equal(preview[0].permittedBidStroops, preview[0].proposedBidStroops);
  assert.equal(preview[0].bindingRestriction, "none");
  assert.equal(preview[1].permittedBidStroops, usdcToStroops(100));
  assert.equal(preview[1].bindingRestriction, "none");
  assert.equal(preview[2].permittedBidStroops, usdcToStroops(100));
  assert.equal(preview[2].bindingRestriction, "max-bid");
  assert.equal(
    preview[2].remainingAppraisalAllowanceStroops,
    remainingAppraisalSpend(mandate, usdcToStroops(0.4)),
  );
  assert.equal(
    preview[2].permittedBidStroops,
    bidFromAppraisal(100.0000001, mandate).bidValue,
  );
});

test("mandate preview reports expired and exhausted allowance restrictions", () => {
  const { clock } = createFakeTime(1_700_000_000_000);
  const now = clock.nowSeconds();
  const { mandate } = createSessionMandate({
    principalSecret: Keypair.random().secret(),
    contractId: "C".repeat(56),
    roundId: 7n,
    itemRef: "sub-rosa://preview",
    basePriceUsdc: 100,
    maxBidStroops: usdcToStroops(100),
    maxEscrowStroops: usdcToStroops(120),
    maxAppraisalSpendStroops: usdcToStroops(1),
    appraisalPriceStroops: usdcToStroops(0.1),
    commitDeadline: now + 3600,
    clock,
  });

  const expired = previewMandateScenarios({
    mandate,
    now: mandate.expiresAt + 1,
    spentSoFarStroops: 0n,
    appraisalResults: [{ label: "expired", suggestedMaxBid: 50 }],
  });
  assert.equal(expired[0].permittedBidStroops, 0n);
  assert.equal(expired[0].bindingRestriction, "mandate-expired");

  const exhausted = previewMandateScenarios({
    mandate,
    now,
    spentSoFarStroops: usdcToStroops(1),
    appraisalResults: [{ label: "exhausted", suggestedMaxBid: 50 }],
  });
  assert.equal(exhausted[0].permittedBidStroops, 0n);
  assert.equal(exhausted[0].bindingRestriction, "appraisal-spend-exhausted");
  assert.equal(exhausted[0].remainingAppraisalAllowanceStroops, 0n);
});

test("commit status reports pending then committed only after the SDK commit resolves", async () => {
  const f = bidderFixture();
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const base = f.deps.createClient;
  f.deps.createClient = (o) => ({ ...base(o), commit: async () => { await gate; f.calls.committed++; } });
  f.config.onCommitStatus = (o) => seen.push(o.status);
  const running = runBidderAgent(f.config, f.deps);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, ["pending"]);
  release();
  const result = await running;
  assert.deepEqual(seen, ["pending", "committed"]);
  assert.deepEqual(result.commit, { status: "committed", bidder: f.config.mandate.sessionKey });
});

test("SDK commit failure reports failed with the SDK error code and never committed", async () => {
  const f = bidderFixture();
  const seen: Array<{ status: string; code?: string }> = [];
  const base = f.deps.createClient;
  f.deps.createClient = (o) => ({ ...base(o), commit: async () => {
    throw Object.assign(new Error("contract rejected"), { name: "SubRosaPreflightError", contractErrorCode: 7 });
  } });
  f.config.onCommitStatus = (o) => seen.push({ status: o.status, ...(o.status === "failed" ? { code: o.code } : {}) });
  await assert.rejects(runBidderAgent(f.config, f.deps), /contract rejected/);
  assert.deepEqual(seen, [{ status: "pending" }, { status: "failed", code: "SubRosaPreflightError#7" }]);
});

test("appraisal latency reducer handles overlap, timeouts and incomplete records", () => {
  const summary = summarizeAppraisalLatency([
    { status: "completed", durationMs: 75 },
    { status: "completed", durationMs: 125 },
    { status: "timeout", durationMs: 3000 },
    { status: "failed", durationMs: 600 },
  ]);
  assert.equal(summary.completed, 2);
  assert.equal(summary.incomplete, 2);
  assert.equal(summary.timeouts, 1);
  assert.deepEqual(summary.durationRangesMs, {
    "<100": 1, "100-499": 1, "500-999": 1, "1000-2499": 0, ">=2500": 1,
  });
  const bounded = createAppraisalLatencyReducer(2);
  bounded.record({ status: "completed", durationMs: 10 });
  bounded.record({ status: "completed", durationMs: 20 });
  bounded.record({ status: "completed", durationMs: 30 });
  assert.equal(bounded.summarize().samples, 2);
});
