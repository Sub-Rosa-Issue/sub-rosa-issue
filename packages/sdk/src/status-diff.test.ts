// Copyright (c) 2026 Sub Rosa contributors
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { KeeperRoundStatusView, KeeperServiceHealth } from "./status.js";
import {
  compareRoundIds,
  diffKeeperStatusSnapshots,
  type StatusSnapshot,
} from "./status-diff.js";

function makeRound(
  roundId: string,
  status: KeeperRoundStatusView["status"],
  overrides: Partial<KeeperRoundStatusView> = {},
): KeeperRoundStatusView {
  return {
    roundId,
    status,
    phase: "complete",
    nextAction: "none",
    commitDeadline: null,
    revealDeadline: null,
    revealRound: null,
    revealReady: false,
    commitClosed: false,
    revealWindowOpen: false,
    voidableAfter: null,
    bidderCount: null,
    revealedCount: null,
    winner: null,
    winningValue: null,
    clearingRule: null,
    settlement: "none",
    lastKeeperAction: null,
    lastError: null,
    retryCount: 0,
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function snapshot(rounds: KeeperRoundStatusView[], overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  const health: KeeperServiceHealth = { rpc: "ok", drand: "ok", checkedAt: "2026-12-20T00:00:00.000Z" };
  return {
    contractId: "contract",
    network: "testnet",
    nowSeconds: 1_700_000_000,
    rounds,
    health,
    ...overrides,
  };
}

describe("diffKeeperStatusSnapshots", () => {
  it("reports added, removed and changed rounds with deterministic order", () => {
    const before = snapshot([
      makeRound("1", "Open", { revealedCount: 0 }),
      makeRound("2", "Revealing", { revealedCount: 2 }),
    ]);
    const after = snapshot([
      makeRound("2", "Settled", { revealedCount: 3, settlement: "terminal", commitDeadline: 10, revealDeadline: 20 }),
      makeRound("3", "Open", { revealedCount: 0 }),
      makeRound("10", "Open"),
      makeRound("9", "Open"),
    ]);

    const diff = diffKeeperStatusSnapshots(before, after);
    assert.equal(diff.comparable, true);
    assert.equal(diff.refusal, null);

    assert.deepEqual(
      diff.addedRounds.map((round) => round.roundId),
      ["3", "9", "10"],
    );
    assert.deepEqual(
      diff.removedRounds.map((round) => round.roundId),
      ["1"],
    );

    // Round 2 is in both: status, reveal count and settlement change separately.
    assert.equal(diff.changedRounds.length, 1);
    const change = diff.changedRounds[0];
    assert.equal(change.roundId, "2");
    assert.deepEqual(change.statusChange, { before: "Revealing", after: "Settled" });
    assert.deepEqual(change.revealCountChange, { before: 2, after: 3 });
    assert.deepEqual(change.settlementChange, { before: "none", after: "terminal" });
    assert.deepEqual(change.deadlineChange, {
      commitDeadline: { before: null, after: 10 },
      revealDeadline: { before: null, after: 20 },
    });

    assert.deepEqual(diff.counts.before, { total: 2, added: 0, removed: 1, changed: 1 });
    assert.deepEqual(diff.counts.after, { total: 4, added: 3, removed: 0, changed: 1 });
    assert.deepEqual(diff.health, { changes: [], degraded: false });
    assert.equal(diff.onlyReordered, false);
  });

  it("keeps missing counts null instead of treating them as zero", () => {
    const before = snapshot([makeRound("1", "Open", { revealedCount: null })]);
    const after = snapshot([makeRound("1", "Open", { revealedCount: null })]);
    const diff = diffKeeperStatusSnapshots(before, after);
    assert.deepEqual(diff.changedRounds, []);
    assert.equal(diff.onlyReordered, true);
    assert.equal(diff.counts.before.total, 1);
  });

  it("keeps a null reveal count null when the other side has a number", () => {
    const before = snapshot([makeRound("1", "Open", { revealedCount: null })]);
    const after = snapshot([makeRound("1", "Open", { revealedCount: 2 })]);
    const diff = diffKeeperStatusSnapshots(before, after);
    assert.deepEqual(diff.changedRounds[0].revealCountChange, { before: null, after: 2 });
  });

  it("reports a missing round as missing, never settled", () => {
    const before = snapshot([makeRound("42", "Settled", { settlement: "terminal" })]);
    const after = snapshot([makeRound("1", "Open")]);
    const diff = diffKeeperStatusSnapshots(before, after);
    assert.deepEqual(diff.removedRounds, [
      { roundId: "42", status: "Settled", reason: "not_seen_in_latest", settlement: "terminal" },
    ]);
    // The missing round does not show up as a changed round with a terminal state.
    assert.equal(diff.changedRounds.some((change) => change.roundId === "42"), false);
  });

  it("accepts reordered input as no changes", () => {
    const before = snapshot([makeRound("1", "Open"), makeRound("2", "Settled", { settlement: "terminal" })]);
    const after = snapshot([makeRound("2", "Settled", { settlement: "terminal" }), makeRound("1", "Open")]);
    const diff = diffKeeperStatusSnapshots(before, after);
    assert.equal(diff.onlyReordered, true);
    assert.deepEqual(diff.addedRounds, []);
    assert.deepEqual(diff.health, { changes: [], degraded: false });
    assert.deepEqual(diff.removedRounds, []);
    assert.deepEqual(diff.changedRounds, []);
  });

  it("handles large IDs beyond 2^53 without mixing them up", () => {
    const big = "9007199254740993";
    const before = snapshot([makeRound(big, "Open"), makeRound("2", "Open")]);
    const after = snapshot([makeRound("2", "Open"), makeRound(big, "Open")]);
    const diff = diffKeeperStatusSnapshots(before, after);
    assert.equal(diff.onlyReordered, true);

    const reordered = diffKeeperStatusSnapshots(snapshot([makeRound(big, "Open")]), snapshot([makeRound("9007199254740994", "Open")]));
    assert.deepEqual(
      reordered.addedRounds.map((round) => round.roundId),
      ["9007199254740994"],
    );
    assert.deepEqual(
      reordered.removedRounds.map((round) => round.roundId),
      [big],
    );
  });

  it("refuses to compare different networks and reports no round changes", () => {
    const before = snapshot([makeRound("1", "Open")], { network: "testnet" });
    const after = snapshot([makeRound("2", "Open")], { network: "mainnet" });
    const diff = diffKeeperStatusSnapshots(before, after);
    assert.equal(diff.comparable, false);
    assert.match(diff.refusal ?? "", /contract\/network changed/);
    assert.deepEqual(diff.addedRounds, []);
    assert.deepEqual(diff.removedRounds, []);
    assert.deepEqual(diff.changedRounds, []);
    assert.equal(diff.onlyReordered, false);
    assert.deepEqual(diff.counts.before, { total: 1, added: null, removed: null, changed: null });
    assert.deepEqual(diff.counts.after, { total: 1, added: null, removed: null, changed: null });
    assert.deepEqual(diff.health, { changes: [], degraded: false });
  });

  it("allows the comparison when explicitly opted out", () => {
    const before = snapshot([makeRound("1", "Open")], { network: "testnet" });
    const after = snapshot([makeRound("2", "Open")], { network: "mainnet" });
    const diff = diffKeeperStatusSnapshots(before, after, { requireSameContractAndNetwork: false });
    assert.equal(diff.comparable, true);
    assert.deepEqual(diff.addedRounds.map((round) => round.roundId), ["2"]);
    assert.deepEqual(diff.removedRounds.map((round) => round.roundId), ["1"]);
  });

  it("reports health changes separately and flags a degraded new snapshot", () => {
    const health = (rpc: KeeperServiceHealth["rpc"], drand: KeeperServiceHealth["drand"]): KeeperServiceHealth => ({
      rpc,
      drand,
      checkedAt: "2026-12-20T00:00:00.000Z",
    });
    const before = snapshot([makeRound("1", "Open")], { health: health("ok", "ok") });
    const after = snapshot([makeRound("1", "Open")], { health: health("ok", "degraded") });

    const diff = diffKeeperStatusSnapshots(before, after);
    assert.deepEqual(diff.health.changes, [{ field: "drand", before: "ok", after: "degraded" }]);
    assert.equal(diff.health.degraded, true);
    assert.equal(diff.changedRounds.length, 0);
    assert.equal(diff.onlyReordered, false);
  });

  it("leaves both snapshots untouched", () => {
    const before = snapshot([
      makeRound("1", "Open", { revealedCount: 1 }),
      makeRound("2", "Open"),
    ]);
    const after = snapshot([makeRound("3", "Open")]);
    const beforeCopy = JSON.parse(JSON.stringify(before));
    const afterCopy = JSON.parse(JSON.stringify(after));

    diffKeeperStatusSnapshots(before, after);
    diffKeeperStatusSnapshots(after, before);

    assert.deepEqual(before, beforeCopy);
    assert.deepEqual(after, afterCopy);
  });

  it("compares IDs in numeric-then-lexicographic order", () => {
    assert.equal(compareRoundIds("2", "10"), -1);
    assert.equal(compareRoundIds("10", "2"), 1);
    assert.equal(compareRoundIds("02", "2"), 1);
    assert.equal(compareRoundIds("a", "b"), -1);
  });
});