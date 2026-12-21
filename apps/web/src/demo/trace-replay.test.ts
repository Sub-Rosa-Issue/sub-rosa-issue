// Copyright (c) 2026 Sub Rosa contributors
// Tests for issue #709: replay the canonical auction trace one phase at a
// time. The projection must expose only what was knowable at the selected
// phase — stepping backwards from settlement to commitment must remove
// later bid amounts and winner info entirely, not merely hide them.
import assert from "node:assert/strict";
import test from "node:test";

import { DEMO_TRACE, type DemoTrace, type LifecyclePhase } from "./trace";
import { projectTraceReplay } from "./trace-replay";

const PHASES: LifecyclePhase[] = [
  "create_round",
  "commit",
  "wait_r",
  "open_reveal",
  "reveal_all",
  "clear",
  "settle",
];

function indexOf(phase: LifecyclePhase): number {
  return DEMO_TRACE.lifecycle.findIndex((entry) => entry.phase === phase);
}

test("canonical trace lifecycle matches the expected replay phases", () => {
  assert.deepEqual(
    DEMO_TRACE.lifecycle.map((entry) => entry.phase),
    PHASES,
  );
});

test("each phase projects only what was knowable at that phase", () => {
  const expectations: Array<{
    phase: LifecyclePhase;
    bidderCount: number;
    bidsKnown: boolean;
    winnerKnown: boolean;
    settlementKnown: boolean;
  }> = [
    { phase: "create_round", bidderCount: 0, bidsKnown: false, winnerKnown: false, settlementKnown: false },
    { phase: "commit", bidderCount: 2, bidsKnown: false, winnerKnown: false, settlementKnown: false },
    { phase: "wait_r", bidderCount: 2, bidsKnown: false, winnerKnown: false, settlementKnown: false },
    { phase: "open_reveal", bidderCount: 2, bidsKnown: false, winnerKnown: false, settlementKnown: false },
    { phase: "reveal_all", bidderCount: 2, bidsKnown: true, winnerKnown: false, settlementKnown: false },
    { phase: "clear", bidderCount: 2, bidsKnown: true, winnerKnown: true, settlementKnown: false },
    { phase: "settle", bidderCount: 2, bidsKnown: true, winnerKnown: true, settlementKnown: true },
  ];

  for (const expected of expectations) {
    const projection = projectTraceReplay(DEMO_TRACE, indexOf(expected.phase));
    assert.equal(projection.phase, expected.phase);
    assert.equal(projection.phaseCount, PHASES.length);
    assert.equal(projection.bidders.length, expected.bidderCount, expected.phase);
    assert.equal(projection.bidsRevealed, expected.bidsKnown, expected.phase);
    assert.equal(projection.outcomeKnown, expected.winnerKnown, expected.phase);
    assert.equal(projection.settled, expected.settlementKnown, expected.phase);

    for (const bidder of projection.bidders) {
      if (expected.bidsKnown) {
        assert.equal(typeof bidder.bidUsdc, "number", `${expected.phase} bid`);
        assert.equal(typeof bidder.escrowUsdc, "number", `${expected.phase} escrow`);
        assert.equal(typeof bidder.valid, "boolean", `${expected.phase} valid`);
        assert.equal(bidder.revealed, true, `${expected.phase} revealed`);
      } else {
        // Sealed: no bid amount, no escrow amount (escrow equals the bid
        // in this trace, so it would leak the value), no validity.
        assert.equal(bidder.bidUsdc, null, `${expected.phase} bid sealed`);
        assert.equal(bidder.escrowUsdc, null, `${expected.phase} escrow withheld`);
        assert.equal(bidder.valid, null, `${expected.phase} valid unknown`);
        assert.equal(bidder.revealed, false, `${expected.phase} not revealed`);
      }
      if (expected.winnerKnown) {
        assert.equal(typeof bidder.winner, "boolean", `${expected.phase} winner`);
      } else {
        assert.equal(bidder.winner, null, `${expected.phase} winner unknown`);
      }
    }

    if (!expected.winnerKnown) {
      assert.equal(projection.outcome, null, `${expected.phase} no outcome`);
    } else {
      assert.ok(projection.outcome, `${expected.phase} outcome present`);
      assert.equal(projection.outcome.winnerLabel, "agent-alpha");
      assert.equal(projection.outcome.winningBidUsdc, 700);
      if (expected.settlementKnown) {
        assert.equal(projection.outcome.operatorReceivedUsdc, 700);
        assert.equal(projection.outcome.refundsUsdc, 459.34);
        assert.equal(projection.outcome.contractBalanceFinalUsdc, 0);
      } else {
        assert.equal(projection.outcome.operatorReceivedUsdc, null);
        assert.equal(projection.outcome.refundsUsdc, null);
        assert.equal(projection.outcome.contractBalanceFinalUsdc, null);
      }
    }

    // Lifecycle progress: earlier steps done, selected active, later
    // pending with their detail text withheld.
    const selected = indexOf(expected.phase);
    projection.steps.forEach((step, index) => {
      assert.equal(
        step.status,
        index < selected ? "done" : index === selected ? "active" : "pending",
        `${expected.phase} step ${step.phase}`,
      );
      if (index > selected) {
        assert.equal(step.detail, null, `${expected.phase} future detail withheld`);
      } else {
        assert.equal(typeof step.detail, "string", `${expected.phase} detail shown`);
      }
    });
    assert.equal(projection.canGoBack, selected > 0);
    assert.equal(projection.canGoForward, selected < PHASES.length - 1);
  }
});

test("stepping backwards from settlement to commitment removes bid amounts and winner info", () => {
  const settled = projectTraceReplay(DEMO_TRACE, indexOf("settle"));
  assert.equal(settled.outcome?.winnerLabel, "agent-alpha");

  const commitment = projectTraceReplay(DEMO_TRACE, indexOf("commit"));
  const serialized = JSON.stringify(commitment);
  assert.ok(!serialized.includes("700"), "winning bid amount must be absent");
  assert.ok(!serialized.includes("459.34"), "losing bid amount must be absent");
  assert.ok(
    !serialized.includes(DEMO_TRACE.bidders[0].address),
    "winner address must be absent before clear",
  );
  assert.ok(!serialized.includes('"winner":true'), "no winner flag");
  assert.equal(commitment.outcome, null);
  assert.deepEqual(
    commitment.bidders.map((bidder) => bidder.label),
    ["agent-alpha", "agent-beta"],
    "bidder identities are public at commitment; only values/outcome are sealed",
  );
});

test("unrevealed bidder stays amount-free even at and after reveal", () => {
  const trace = structuredClone(DEMO_TRACE) as DemoTrace;
  const beta = trace.bidders.find((bidder) => bidder.label === "agent-beta");
  assert.ok(beta);
  beta.revealed = false;
  beta.bidUsdc = null;
  beta.valid = false;

  for (const phase of ["reveal_all", "clear", "settle"] as const) {
    const projection = projectTraceReplay(trace, indexOf(phase));
    const projectedBeta = projection.bidders.find(
      (bidder) => bidder.label === "agent-beta",
    );
    assert.equal(projectedBeta?.bidUsdc, null, phase);
    assert.equal(projectedBeta?.revealed, false, phase);
    assert.equal(projectedBeta?.valid, false, phase);
  }
});

test("projection is pure: it does not mutate the trace", () => {
  const trace = structuredClone(DEMO_TRACE) as DemoTrace;
  const before = structuredClone(trace);
  for (let index = 0; index < PHASES.length; index += 1) {
    projectTraceReplay(trace, index);
  }
  assert.deepEqual(trace, before);
});

test("selected index is clamped to the lifecycle range", () => {
  assert.equal(projectTraceReplay(DEMO_TRACE, -5).phase, "create_round");
  assert.equal(projectTraceReplay(DEMO_TRACE, 999).phase, "settle");
  assert.throws(() => projectTraceReplay(DEMO_TRACE, Number.NaN), TypeError);
});

test("a trace that fails the health check cannot be projected", () => {
  const broken = structuredClone(DEMO_TRACE) as unknown as {
    meta: { contractId?: string };
  };
  delete broken.meta.contractId;
  assert.throws(
    () => projectTraceReplay(broken as DemoTrace, 0),
    /meta\.contractId/,
  );
});

test("out-of-order lifecycle phases are rejected", () => {
  const trace = structuredClone(DEMO_TRACE) as DemoTrace;
  const commit = trace.lifecycle[indexOf("commit")];
  const wait = trace.lifecycle[indexOf("wait_r")];
  trace.lifecycle[indexOf("commit")] = wait;
  trace.lifecycle[indexOf("wait_r")] = commit;
  assert.throws(() => projectTraceReplay(trace, 0), /out of canonical order/);
});
