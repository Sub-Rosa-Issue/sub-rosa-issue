// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";

import { DASHBOARD_FIXTURE } from "./fixture";
import {
  buildSettlementBreakdown,
  formatStroopsUsdc,
  SETTLEMENT_DISCLAIMER,
  usdcNumberToExactStroops,
} from "./settlement-breakdown";
import type { DashboardData, RoundStatus } from "./types";

test("usdcNumberToExactStroops converts decimals and scientific notation accurately", () => {
  assert.equal(usdcNumberToExactStroops(700), 7_000_000_000n);
  assert.equal(usdcNumberToExactStroops(459.34), 4_593_400_000n);
  assert.equal(usdcNumberToExactStroops(0.0000001), 1n);
  assert.equal(usdcNumberToExactStroops(0), 0n);
  assert.equal(usdcNumberToExactStroops(-1), null);
  assert.equal(usdcNumberToExactStroops(Number.NaN), null);
  assert.equal(usdcNumberToExactStroops(Number.POSITIVE_INFINITY), null);
  assert.equal(usdcNumberToExactStroops(null), null);
  assert.equal(usdcNumberToExactStroops(undefined), null);
  assert.equal(usdcNumberToExactStroops(0.00000001), null);
});

test("formatStroopsUsdc preserves exact sub-cent precision", () => {
  assert.equal(formatStroopsUsdc(7_000_000_000n), "700.00");
  assert.equal(formatStroopsUsdc(4_593_400_000n), "459.34");
  assert.equal(formatStroopsUsdc(1n), "0.0000001");
  assert.equal(formatStroopsUsdc(-1n), "-0.0000001");
  assert.equal(formatStroopsUsdc(12_345_000_000n), "1,234.50");
});

test("balanced settled round reconciles escrow and allocation to 0n", () => {
  const breakdown = buildSettlementBreakdown(DASHBOARD_FIXTURE);
  assert.equal(breakdown.status, "balanced");
  assert.equal(breakdown.isOnChainVerification, false);
  assert.equal(breakdown.disclaimer, SETTLEMENT_DISCLAIMER);
  assert.equal(breakdown.sealedValuesIncluded, false);
  assert.equal(breakdown.escrowTotalStroops, 11_593_400_000n);
  assert.equal(breakdown.operatorReceivedStroops, 7_000_000_000n);
  assert.equal(breakdown.refundsStroops, 4_593_400_000n);
  assert.equal(breakdown.contractBalanceStroops, 0n);
  assert.equal(breakdown.allocatedTotalStroops, 11_593_400_000n);
  assert.equal(breakdown.differenceStroops, 0n);
  assert.deepEqual(breakdown.missingInputs, []);
});

test("one-unit (1 stroop) gap is detected without floating-point drift", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    settlement: {
      operatorReceivedUsdc: 700,
      refundsUsdc: 459.3399999,
      contractBalance: 0,
      note: "one stroop short",
    },
  };
  const breakdown = buildSettlementBreakdown(data);
  assert.equal(breakdown.status, "gap");
  assert.equal(breakdown.differenceStroops, 1n);
  assert.equal(breakdown.isOnChainVerification, false);
  assert.equal(formatStroopsUsdc(breakdown.differenceStroops!), "0.0000001");
});

test("voided round balances when all escrow is refunded", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    round: {
      ...DASHBOARD_FIXTURE.round,
      status: "Voided",
      winner: null,
      winningBid: null,
    },
    settlement: {
      operatorReceivedUsdc: 0,
      refundsUsdc: 1159.34,
      contractBalance: 0,
      note: "voided refund complete",
    },
  };
  const breakdown = buildSettlementBreakdown(data);
  assert.equal(breakdown.status, "balanced");
  assert.equal(breakdown.operatorReceivedStroops, 0n);
  assert.equal(breakdown.refundsStroops, 11_593_400_000n);
  assert.equal(breakdown.differenceStroops, 0n);
});

test("voided round without bidders balances at zero escrow", () => {
  const breakdown = buildSettlementBreakdown({
    ...DASHBOARD_FIXTURE,
    round: {
      ...DASHBOARD_FIXTURE.round,
      status: "Voided",
      winner: null,
      winningBid: null,
    },
    bidders: [],
    settlement: {
      operatorReceivedUsdc: 0,
      refundsUsdc: 0,
      contractBalance: 0,
      note: "",
    },
  });
  assert.equal(breakdown.status, "balanced");
  assert.equal(breakdown.escrowTotalStroops, 0n);
  assert.equal(breakdown.differenceStroops, 0n);
  assert.deepEqual(breakdown.missingInputs, []);
});

test("incomplete snapshot reports explicit missing input paths", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    bidders: [
      { ...DASHBOARD_FIXTURE.bidders[0]!, escrowUsdc: Number.NaN },
      DASHBOARD_FIXTURE.bidders[1]!,
    ],
    settlement: {
      operatorReceivedUsdc: 700,
      refundsUsdc: undefined as unknown as number,
      contractBalance: 0,
      note: "",
    },
  };
  const breakdown = buildSettlementBreakdown(data);
  assert.equal(breakdown.status, "incomplete");
  assert.equal(breakdown.differenceStroops, null);
  assert.deepEqual(breakdown.missingInputs, [
    "bidders[0].escrowUsdc",
    "settlement.refundsUsdc",
  ]);
});

for (const status of ["Open", "Revealing", "Cleared"] satisfies RoundStatus[]) {
  test(`${status} phase withholds breakdown outcome details`, () => {
    const data: DashboardData = {
      ...DASHBOARD_FIXTURE,
      round: { ...DASHBOARD_FIXTURE.round, status },
    };
    const breakdown = buildSettlementBreakdown(data);
    assert.equal(breakdown.status, "hidden");
    assert.equal(breakdown.escrowTotalStroops, null);
    assert.equal(breakdown.allocatedTotalStroops, null);
    assert.equal(breakdown.differenceStroops, null);
    assert.equal(breakdown.sealedValuesIncluded, false);
  });
}

test("unrevealed sealed bid values are excluded from the breakdown", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    bidders: [
      {
        address: "GSECRETBIDDER",
        label: "sealed-bidder",
        committed: true,
        revealed: false,
        valid: null,
        settled: false,
        escrowUsdc: 500,
        bidUsdc: 423.45,
      },
    ],
    settlement: {
      operatorReceivedUsdc: 0,
      refundsUsdc: 500,
      contractBalance: 0,
      note: "",
    },
  };
  const breakdown = buildSettlementBreakdown(data);
  assert.equal(breakdown.status, "balanced");
  assert.equal(breakdown.sealedValuesIncluded, false);
  const serialized = JSON.stringify(breakdown, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  assert.doesNotMatch(serialized, /423\.45|GSECRETBIDDER|sealed-bidder/);
});
