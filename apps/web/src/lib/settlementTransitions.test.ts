import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SettlementTransitionModel,
  type SettlementPublicSnapshot,
} from "./settlementTransitions";

const NETWORK = "Test SDF Network ; September 2015";

function snap(
  patch: Partial<SettlementPublicSnapshot> = {},
): SettlementPublicSnapshot {
  return {
    network: NETWORK,
    roundId: "42",
    phase: "Open",
    bidderCount: 2,
    revealedCount: 0,
    winner: null,
    winningValue: null,
    ...patch,
  };
}

function model() {
  let now = 0;
  return new SettlementTransitionModel({ now: () => (now += 1) });
}

test("initial load announces one baseline and duplicate snapshots are ignored", () => {
  const m = model();
  const first = m.observe(snap());
  assert.ok(first);
  assert.equal(first.reason, "initial");
  assert.match(first.message, /^Round #42 on .*: Open\. 0\/2 bids revealed\.$/);

  assert.equal(m.observe(snap()), null);
  assert.equal(m.observe(snap()), null);
  assert.equal(m.getState().history.length, 1);
  assert.equal(m.getState().liveMessage, first.message);
});

test("changes need two identical observations before they are announced", () => {
  const m = model();
  m.observe(snap());

  const pending = snap({ phase: "Revealing", revealedCount: 1 });
  assert.equal(m.observe(pending), null);
  assert.equal(m.getState().current?.phase, "Open");
  const second = snap({ phase: "Revealing", revealedCount: 1 });
  const announced = m.observe(second);
  assert.ok(announced);
  assert.equal(announced.reason, "change");
  assert.match(announced.message, /changed from Open to Revealing/);
  assert.match(announced.message, /1\/2 bids revealed/);

  // Same confirmed snapshot again is a duplicate.
  assert.equal(m.observe(second), null);
  assert.equal(m.observe(snap({ phase: "Revealing", revealedCount: 1 })), null);
});

test("burst updates coalesce to the last stable public state", () => {
  const m = model();
  m.observe(snap());

  const revealing = snap({ phase: "Revealing", revealedCount: 1 });
  const cleared = snap({
    phase: "Cleared",
    revealedCount: 2,
    winner: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    winningValue: "5000000",
  });
  const settled = snap({
    phase: "Settled",
    revealedCount: 2,
    winner: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    winningValue: "5000000",
  });

  // Burst: each candidate appears once and is replaced before confirmation.
  assert.equal(m.observe(revealing), null);
  assert.equal(m.observe(cleared), null);
  assert.equal(m.observe(settled), null);

  const announced = m.observe(settled);
  assert.ok(announced);
  assert.equal(announced.phase, "Settled");
  assert.equal(announced.reason, "change");
  assert.match(announced.message, /changed from Open to Settled/);
  assert.match(announced.message, /2\/2 bids revealed/);
  assert.match(announced.message, /Winner GABC…WXYZ/);
  assert.match(announced.message, /Winning value 5000000/);
  assert.equal(m.getState().history.length, 2);
});

test("round changes start a new scope and announce the new baseline", () => {
  const m = model();
  m.observe(snap());
  m.observe(snap({ phase: "Revealing", revealedCount: 1 }));
  const revealing = m.observe(snap({ phase: "Revealing", revealedCount: 1 }));
  assert.ok(revealing);

  const nextRound = snap({ roundId: "43", phase: "Open", revealedCount: 0 });
  const changed = m.observe(nextRound);
  assert.ok(changed);
  assert.equal(changed.reason, "round-change");
  assert.equal(changed.roundId, "43");
  assert.match(changed.message, /Round changed to #43/);
  assert.equal(m.getState().activeScope, `${NETWORK}::43`);

  // A network change is a separate scope too.
  const nextNetwork = snap({ network: "Public Global Stellar Network", roundId: "43" });
  const networkChanged = m.observe(nextNetwork);
  assert.ok(networkChanged);
  assert.equal(networkChanged.reason, "round-change");

  // Returning to an earlier round announces it again as a round change.
  const back = m.observe(nextRound);
  assert.ok(back);
  assert.equal(back.roundId, "43");
});

test("state for a round stays scoped to its own network and round", () => {
  const m = model();
  m.observe(snap({ roundId: "42" }));
  m.observe(snap({ roundId: "43" }));

  // A change for round 42 is confirmed against round 42's own baseline, and
  // because it is not the active scope the baseline is re-announced first.
  const switchBack = m.observe(snap({ roundId: "42" }));
  assert.ok(switchBack);
  assert.equal(switchBack.reason, "round-change");
  assert.equal(switchBack.roundId, "42");
});

test("pause stops live announcements, resume re-enables them", () => {
  const m = model();
  m.observe(snap());
  m.pause();
  assert.equal(m.getState().paused, true);
  assert.equal(m.getState().liveMessage, "");

  const revealing = snap({ phase: "Revealing", revealedCount: 1 });
  m.observe(revealing);
  const announcedWhilePaused = m.observe(revealing);
  assert.ok(announcedWhilePaused);
  // History still records the update, but nothing goes to the live region.
  assert.equal(m.getState().liveMessage, "");
  assert.equal(m.getState().history.length, 2);

  m.resume();
  assert.equal(m.getState().paused, false);
  assert.equal(m.getState().liveMessage, "Announcements resumed.");

  const cleared = snap({ phase: "Cleared", revealedCount: 2, winner: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ" });
  m.observe(cleared);
  const announced = m.observe(cleared);
  assert.ok(announced);
  assert.equal(m.getState().liveMessage, announced.message);
});

test("history is bounded and messages are truncated", () => {
  const m = new SettlementTransitionModel({ maxHistory: 3, maxMessageLength: 64 });
  m.observe(snap());
  for (const [i, phase] of (["Revealing", "Cleared", "Settled"] as const).entries()) {
    const s = snap({ phase, revealedCount: Math.min(2, i + 1), winner: "G".repeat(56) });
    m.observe(s);
    m.observe(s);
  }
  const state = m.getState();
  assert.equal(state.history.length, 3);
  assert.ok(state.history.every((entry) => entry.message.length <= 64));
  assert.ok(state.history[0].message.endsWith("…") || state.history[0].message.length <= 64);
});

test("public output never contains hidden bidder fields", () => {
  const m = model();
  m.observe(snap());
  const s = snap({
    phase: "Cleared",
    revealedCount: 2,
    winner: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    winningValue: "5000000",
  });
  m.observe(s);
  m.observe(s);

  const serialized = JSON.stringify(m.getState());
  assert.equal(serialized.includes("bidStates"), false);
  assert.equal(serialized.includes("sealedCiphertext"), false);
  assert.equal(serialized.includes("auditor"), false);
  const current = m.getState().current;
  assert.ok(current);
  assert.deepEqual(Object.keys(current).sort(), [
    "bidderCount",
    "network",
    "phase",
    "revealedCount",
    "roundId",
    "winner",
    "winningValue",
  ]);
});
