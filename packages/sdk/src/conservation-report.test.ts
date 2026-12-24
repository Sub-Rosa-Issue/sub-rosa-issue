// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  evaluateEscrowConservation,
  type EscrowConservationIssue,
  type EscrowConservationReport,
  type EscrowConservationTotals,
} from "./conservation.js";
import {
  describeEscrowConservation,
  renderEscrowConservationText,
} from "./conservation-report.js";
import {
  renderConservationExample,
  syntheticSettleReport,
  syntheticVoidReport,
} from "../scripts/conservation-report-example.js";

/** One USDC in units (7 decimal places). */
const USDC = 10_000_000n;

function report(
  totals: Partial<EscrowConservationTotals> & { bidders?: number } = {},
): EscrowConservationReport {
  return evaluateEscrowConservation({
    bidders: 4,
    escrowHeld: 1000n * USDC,
    refundable: 600n * USDC,
    payable: 300n * USDC,
    winnerEscrow: 400n * USDC,
    ...totals,
  });
}

function issue(code: EscrowConservationIssue["code"], bidder?: string): EscrowConservationIssue {
  return bidder === undefined
    ? { code, message: `${code} happened` }
    : { code, message: `${code} happened to ${bidder}`, bidder };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

describe("describeEscrowConservation: exact balance", () => {
  it("is balanced, with no difference and every amount in exact units", () => {
    const view = describeEscrowConservation(report(), { phase: "settle" });

    assert.equal(view.verdict, "balanced");
    assert.equal(view.conserved, true);
    assert.equal(view.phase, "settle");
    assert.equal(view.bidders, 4);
    assert.deepEqual(view.issues, []);
    assert.deepEqual(view.amounts.escrowHeld, { units: "10000000000", usdc: "1000.0000000" });
    assert.deepEqual(view.amounts.refundable, { units: "6000000000", usdc: "600.0000000" });
    assert.deepEqual(view.amounts.payable, { units: "3000000000", usdc: "300.0000000" });
    assert.deepEqual(view.amounts.winnerEscrow, { units: "4000000000", usdc: "400.0000000" });
    assert.deepEqual(view.amounts.moved, { units: "10000000000", usdc: "1000.0000000" });
    assert.deepEqual(view.differences.unaccounted, { units: "0", usdc: "0.0000000" });
    assert.deepEqual(view.differences.winnerSurplus, { units: "1000000000", usdc: "+100.0000000" });
    assert.equal(view.summary, "settle balances: 1000.0000000 USDC held, all of it moved");
  });

  it("renders a balanced report in three lines, without a difference line", () => {
    const text = renderEscrowConservationText(describeEscrowConservation(report(), { phase: "settle" }));
    assert.equal(
      text,
      [
        "settle: BALANCED (4 bidders)",
        "  held 1000.0000000 USDC, moves 1000.0000000 = refunds 600.0000000 + winner 400.0000000 (payout 300.0000000)",
      ].join("\n"),
    );
  });

  it("names the operation: clear, settle and void", () => {
    for (const phase of ["clear", "settle", "void"] as const) {
      const view = describeEscrowConservation(report(), { phase });
      assert.equal(view.phase, phase);
      assert.ok(renderEscrowConservationText(view).startsWith(`${phase}: BALANCED`));
      assert.ok(view.summary.startsWith(`${phase} `));
    }
  });

  it("describes a void where everything is refunded", () => {
    const view = describeEscrowConservation(
      report({ bidders: 3, escrowHeld: 90n * USDC, refundable: 90n * USDC, payable: 0n, winnerEscrow: 0n }),
      { phase: "void" },
    );
    assert.equal(view.verdict, "balanced");
    assert.equal(view.amounts.moved.usdc, "90.0000000");
    assert.equal(view.differences.winnerSurplus.usdc, "0.0000000");
  });
});

describe("describeEscrowConservation: a one-unit difference", () => {
  it("shows one unit locked as +1 unit and +0.0000001 USDC, a verified mismatch", () => {
    const view = describeEscrowConservation(report({ escrowHeld: 1000n * USDC + 1n }), { phase: "settle" });

    assert.equal(view.verdict, "verified_mismatch");
    assert.equal(view.conserved, false);
    assert.deepEqual(view.differences.unaccounted, { units: "1", usdc: "+0.0000001" });
    assert.deepEqual(view.issues.map((g) => [g.code, g.category, g.count]), [["escrow_stranded", "imbalance", 1]]);
    assert.equal(
      view.summary,
      "settle would fail: 1000.0000001 USDC is held but only 1000.0000000 moves: +0.0000001 USDC stays locked",
    );
    assert.equal(
      renderEscrowConservationText(view),
      [
        "settle: VERIFIED MISMATCH (4 bidders)",
        "  held 1000.0000001 USDC, moves 1000.0000000 = refunds 600.0000000 + winner 400.0000000 (payout 300.0000000)",
        "  unaccounted +0.0000001 USDC (+1 unit): stays locked",
        "  issues:",
        "    [imbalance] escrow_stranded x1",
      ].join("\n"),
    );
  });

  it("shows one unit too few held as a negative difference with no escrow behind it", () => {
    const view = describeEscrowConservation(report({ escrowHeld: 1000n * USDC - 1n }), { phase: "void" });

    assert.equal(view.verdict, "verified_mismatch");
    assert.deepEqual(view.differences.unaccounted, { units: "-1", usdc: "-0.0000001" });
    assert.deepEqual(view.issues, [], "the source report raises no issue for a shortfall; the difference still shows it");
    assert.equal(
      view.summary,
      "void would fail: 1000.0000000 USDC moves but only 999.9999999 is held: -0.0000001 USDC has no escrow behind it",
    );
    assert.match(renderEscrowConservationText(view), /unaccounted -0\.0000001 USDC \(-1 unit\): has no escrow behind it/);
  });

  it("shows the winner's escrow falling short of the payout", () => {
    const view = describeEscrowConservation(
      report({ escrowHeld: 900n * USDC, refundable: 700n * USDC, payable: 300n * USDC, winnerEscrow: 200n * USDC }),
      { phase: "settle" },
    );

    assert.equal(view.verdict, "verified_mismatch");
    assert.deepEqual(view.differences.unaccounted, { units: "0", usdc: "0.0000000" });
    assert.deepEqual(view.differences.winnerSurplus, { units: "-1000000000", usdc: "-100.0000000" });
    assert.equal(view.summary, "settle would fail: the winner's escrow is short of the payout by 100.0000000 USDC");
    assert.match(renderEscrowConservationText(view), /winner short of payout by 100\.0000000 USDC/);
  });
});

describe("describeEscrowConservation: several issue codes", () => {
  const issues = [
    issue("duplicate_bidder", "GAAA"),
    issue("bid_state_missing", "GBBB"),
    issue("duplicate_bidder", "GAAA"),
    issue("duplicate_bidder", "GCCC"),
    issue("cursor_stalled"),
    issue("bidder_already_settled", "GDDD"),
  ];

  it("groups by code with counts and distinct bidders, evidence problems first", () => {
    const view = describeEscrowConservation(report({ issues }), { phase: "settle" });

    assert.deepEqual(
      view.issues.map((g) => ({ code: g.code, category: g.category, count: g.count, bidders: g.bidders })),
      [
        { code: "bid_state_missing", category: "evidence", count: 1, bidders: ["GBBB"] },
        { code: "cursor_stalled", category: "evidence", count: 1, bidders: [] },
        { code: "duplicate_bidder", category: "evidence", count: 3, bidders: ["GAAA", "GCCC"] },
        { code: "bidder_already_settled", category: "state", count: 1, bidders: ["GDDD"] },
      ],
    );
    assert.equal(view.issues[2].message, "duplicate_bidder happened to GAAA", "the first message of the code is kept");
  });

  it("calls it incomplete evidence rather than a verified mismatch", () => {
    const view = describeEscrowConservation(report({ issues }), { phase: "settle" });

    assert.equal(view.verdict, "incomplete_evidence");
    assert.equal(
      view.summary,
      "settle evidence is incomplete (5 problems in 3 kinds); the imbalance cannot be verified",
    );
  });

  it("renders the groups compactly and marks the difference unverified", () => {
    const text = renderEscrowConservationText(
      describeEscrowConservation(report({ escrowHeld: 1000n * USDC + 5n, issues }), { phase: "settle" }),
    );
    assert.equal(
      text,
      [
        "settle: INCOMPLETE EVIDENCE (4 bidders)",
        "  held 1000.0000005 USDC, moves 1000.0000000 = refunds 600.0000000 + winner 400.0000000 (payout 300.0000000)",
        "  unaccounted +0.0000005 USDC (+5 units), unverified",
        "  issues:",
        "    [evidence] bid_state_missing x1 (GBBB)",
        "    [evidence] cursor_stalled x1",
        "    [evidence] duplicate_bidder x3 (GAAA, GCCC)",
        "    [state] bidder_already_settled x1 (GDDD)",
        "    [imbalance] escrow_stranded x1",
      ].join("\n"),
    );
  });

  it("names at most three bidders per code and counts the rest", () => {
    const many = ["G1", "G2", "G3", "G4", "G5"].map((b) => issue("bid_state_missing", b));
    const text = renderEscrowConservationText(describeEscrowConservation(report({ issues: many }), { phase: "clear" }));
    assert.match(text, /\[evidence\] bid_state_missing x5 \(G1, G2, G3, \+2 more\)/);
  });

  it("does not depend on the order the issues were reported in", () => {
    const a = describeEscrowConservation(report({ issues }), { phase: "settle" });
    const b = describeEscrowConservation(report({ issues: [...issues].reverse() }), { phase: "settle" });
    assert.deepEqual(
      a.issues.map((g) => [g.code, g.count]),
      b.issues.map((g) => [g.code, g.count]),
    );
  });
});

describe("describeEscrowConservation: incomplete evidence versus a verified mismatch", () => {
  const evidenceCodes = [
    "page_total_drift",
    "duplicate_bidder",
    "page_count_mismatch",
    "cursor_stalled",
    "bid_state_missing",
    "index_mismatch",
    "winner_not_indexed",
    "escrow_locked",
  ] as const;

  for (const code of evidenceCodes) {
    it(`treats ${code} as incomplete evidence`, () => {
      const view = describeEscrowConservation(report({ issues: [issue(code)] }), { phase: "settle" });
      assert.equal(view.verdict, "incomplete_evidence");
      assert.equal(view.issues[0].category, "evidence");
    });
  }

  for (const code of ["bidder_already_settled", "round_wrong_status", "no_winner"] as const) {
    it(`treats ${code} as a verified problem, because the walk itself was complete`, () => {
      const view = describeEscrowConservation(report({ issues: [issue(code)] }), { phase: "settle" });
      assert.equal(view.verdict, "verified_mismatch");
      assert.equal(view.issues[0].category, "state");
    });
  }

  it("says so when the amounts balance but the round is blocked", () => {
    const view = describeEscrowConservation(report({ issues: [issue("round_wrong_status"), issue("no_winner")] }), {
      phase: "settle",
    });
    assert.equal(view.verdict, "verified_mismatch");
    assert.deepEqual(view.differences.unaccounted, { units: "0", usdc: "0.0000000" });
    assert.equal(view.summary, "settle would fail: the amounts balance but the round is blocked (no_winner, round_wrong_status)");
  });

  it("never calls a code it does not know a verified mismatch", () => {
    const unknown = { code: "from_a_newer_sdk", message: "x" } as unknown as EscrowConservationIssue;
    const view = describeEscrowConservation(report({ issues: [unknown] }), { phase: "settle" });
    assert.equal(view.verdict, "incomplete_evidence");
    assert.equal(view.issues[0].category, "evidence");
  });

  it("does not mistake a property of Object.prototype for a known code", () => {
    const sneaky = { code: "toString", message: "x" } as unknown as EscrowConservationIssue;
    const view = describeEscrowConservation(report({ issues: [sneaky] }), { phase: "settle" });
    assert.equal(view.verdict, "incomplete_evidence");
  });

  it("keeps a large figure labelled unverified when the evidence is incomplete", () => {
    const view = describeEscrowConservation(
      report({ escrowHeld: 5000n * USDC, issues: [issue("page_total_drift")] }),
      { phase: "settle" },
    );
    assert.equal(view.verdict, "incomplete_evidence");
    assert.equal(view.differences.unaccounted.usdc, "+4000.0000000");
    assert.match(renderEscrowConservationText(view), /unaccounted \+4000\.0000000 USDC \(\+40000000000 units\), unverified/);
  });
});

describe("describeEscrowConservation: large amounts keep every digit", () => {
  const huge = 123_456_789_012_345_678_901_234_567_890n;

  it("formats a value far beyond 2^53 exactly", () => {
    assert.notEqual(BigInt(Number(huge)), huge, "the value is not representable as a number");
    const view = describeEscrowConservation(
      report({ escrowHeld: huge + 1n, refundable: huge / 2n, payable: 0n, winnerEscrow: huge - huge / 2n }),
      { phase: "settle" },
    );
    assert.equal(view.amounts.escrowHeld.units, "123456789012345678901234567891");
    assert.equal(view.amounts.escrowHeld.usdc, "12345678901234567890123.4567891");
    assert.deepEqual(view.differences.unaccounted, { units: "1", usdc: "+0.0000001" });
    assert.equal(view.verdict, "verified_mismatch");
  });

  it("survives a JSON round trip with every digit", () => {
    const original = report({ escrowHeld: huge + 1n, refundable: huge / 2n, payable: 0n, winnerEscrow: huge - huge / 2n });
    const view = describeEscrowConservation(original, { phase: "settle" });

    const parsed = JSON.parse(JSON.stringify(view)) as typeof view;

    assert.deepEqual(parsed, view);
    assert.equal(BigInt(parsed.amounts.escrowHeld.units), original.escrowHeld);
    assert.equal(BigInt(parsed.amounts.refundable.units), original.refundable);
    assert.equal(BigInt(parsed.amounts.moved.units), original.refundable + (original.winnerEscrow ?? 0n));
    assert.equal(BigInt(parsed.differences.unaccounted.units), original.stranded);
  });

  it("is serialisable even though the source report holds bigints", () => {
    const original = report();
    assert.throws(() => JSON.stringify(original), TypeError, "the raw report cannot be stringified");
    assert.doesNotThrow(() => JSON.stringify(describeEscrowConservation(original, { phase: "settle" })));
  });

  it("puts only strings, numbers, booleans and plain containers in the view", () => {
    const view = describeEscrowConservation(report({ issues: [issue("duplicate_bidder", "GAAA")] }), { phase: "settle" });
    const walk = (value: unknown): void => {
      assert.notEqual(typeof value, "bigint");
      assert.notEqual(typeof value, "function");
      assert.notEqual(typeof value, "undefined");
      if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(view);
  });

  it("handles a negative difference of a large size", () => {
    const view = describeEscrowConservation(
      report({ escrowHeld: huge, refundable: huge, payable: 0n, winnerEscrow: 7n }),
      { phase: "void" },
    );
    assert.deepEqual(view.differences.unaccounted, { units: "-7", usdc: "-0.0000007" });
  });
});

describe("describeEscrowConservation: the source report is left alone", () => {
  it("accepts a deeply frozen report and leaves it equal to a copy taken before", () => {
    const source = deepFreeze(
      report({ escrowHeld: 1000n * USDC + 1n, issues: [issue("duplicate_bidder", "GAAA"), issue("cursor_stalled")] }),
    );
    const before = structuredClone(source);

    describeEscrowConservation(source, { phase: "settle" });

    assert.deepEqual(source, before);
    assert.equal(source.issues.length, before.issues.length);
  });

  it("returns a view that shares nothing mutable with the source", () => {
    const source = report({ issues: [issue("duplicate_bidder", "GAAA")] });
    const before = structuredClone(source);

    const view = describeEscrowConservation(source, { phase: "settle" });
    view.issues[0].bidders.push("GINTRUDER");
    view.issues.length = 0;
    view.amounts.escrowHeld.units = "0";

    assert.deepEqual(source, before);
  });

  it("gives the same answer when asked twice", () => {
    const source = report({ issues: [issue("duplicate_bidder", "GAAA")] });
    assert.deepEqual(
      describeEscrowConservation(source, { phase: "settle" }),
      describeEscrowConservation(source, { phase: "settle" }),
    );
  });

  it("does not change the view's text when the view is rendered", () => {
    const view = describeEscrowConservation(report({ escrowHeld: 1000n * USDC + 1n }), { phase: "settle" });
    const before = structuredClone(view);
    renderEscrowConservationText(view);
    assert.deepEqual(view, before);
  });
});

describe("describeEscrowConservation: decimals", () => {
  it("places the decimal point by the asset's decimals", () => {
    const six = describeEscrowConservation(report({ escrowHeld: 1_500_000n, refundable: 1_500_000n, payable: 0n, winnerEscrow: 0n }), {
      phase: "void",
      decimals: 6,
    });
    assert.equal(six.amounts.escrowHeld.usdc, "1.500000");
    assert.equal(six.decimals, 6);

    const zero = describeEscrowConservation(report({ escrowHeld: 15n, refundable: 15n, payable: 0n, winnerEscrow: 0n }), {
      phase: "void",
      decimals: 0,
    });
    assert.equal(zero.amounts.escrowHeld.usdc, "15");
  });

  it("pads small values with leading zeros", () => {
    const view = describeEscrowConservation(report({ escrowHeld: 5n, refundable: 5n, payable: 0n, winnerEscrow: 0n }), { phase: "void" });
    assert.equal(view.amounts.escrowHeld.usdc, "0.0000005");
  });

  for (const decimals of [Number.NaN, -1, 19, 1.5, Number.POSITIVE_INFINITY]) {
    it(`rejects decimals ${decimals}`, () => {
      assert.throws(() => describeEscrowConservation(report(), { phase: "settle", decimals }), RangeError);
    });
  }
});

describe("the runnable example", () => {
  const output = renderConservationExample();

  it("explains the synthetic settle as a verified one-unit mismatch", () => {
    assert.ok(
      output.startsWith(
        [
          "settle: VERIFIED MISMATCH (4 bidders)",
          "  held 1000.0000001 USDC, moves 1000.0000000 = refunds 600.0000000 + winner 400.0000000 (payout 300.0000000)",
          "  unaccounted +0.0000001 USDC (+1 unit): stays locked",
          "  issues:",
          "    [imbalance] escrow_stranded x1",
          "",
        ].join("\n"),
      ),
    );
  });

  it("explains the synthetic void as incomplete evidence with an unverified figure", () => {
    assert.ok(output.includes("void: INCOMPLETE EVIDENCE (3 bidders)"));
    assert.ok(output.includes("unaccounted +30.0000000 USDC (+300000000 units), unverified"));
    assert.ok(output.includes("[evidence] bid_state_missing x1 (GBBBB)"));
  });

  it("ends with the settle view as JSON that parses back to the same view", () => {
    const json = output.slice(output.indexOf("{"));
    assert.deepEqual(JSON.parse(json), describeEscrowConservation(syntheticSettleReport(), { phase: "settle" }));
  });

  it("is the same every time", () => {
    assert.equal(renderConservationExample(), output);
    assert.equal(syntheticVoidReport().conserved, false);
  });
});
