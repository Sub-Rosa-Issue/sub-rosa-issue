// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";

import {
  diffBidderParticipation,
  filterBidders,
  sameRoundIdentity,
  roundIdentityOf,
  type BidderMilestone,
} from "./bidder-changes";
import { DASHBOARD_FIXTURE } from "./fixture";
import type { BidderProgress, DashboardData } from "./types";

function bidder(
  address: string,
  overrides: Partial<Omit<BidderProgress, "address">> = {},
): BidderProgress {
  return {
    address,
    committed: false,
    revealed: false,
    valid: null,
    settled: false,
    escrowUsdc: 100,
    bidUsdc: null,
    ...overrides,
  };
}

function snapshot({
  roundId = 1,
  network = DASHBOARD_FIXTURE.meta.network,
  contractId = DASHBOARD_FIXTURE.meta.contractId,
  bidders,
}: {
  roundId?: number;
  network?: string;
  contractId?: string;
  bidders: BidderProgress[];
}): DashboardData {
  return {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, roundId, network, contractId },
    bidders,
  };
}

function milestonesOf(
  diff: ReturnType<typeof diffBidderParticipation>,
  address: string,
): BidderMilestone[] {
  return diff?.changes.find((change) => change.address === address)?.milestones ?? [];
}

test("reordered bidders do not produce false changes", () => {
  const previous = snapshot({
    bidders: [
      bidder("GA", { committed: true }),
      bidder("GB", { committed: true, revealed: true }),
    ],
  });
  const current = snapshot({
    bidders: [
      bidder("GB", { committed: true, revealed: true }),
      bidder("GA", { committed: true }),
    ],
  });

  const diff = diffBidderParticipation(previous, current);

  assert.ok(diff);
  assert.equal(diff.changedBidders, 0);
  assert.deepEqual(diff.changes, []);
  assert.deepEqual(diff.counts, { committed: 0, revealed: 0, settled: 0 });
});

test("a newly participating bidder is reported as a new committed bidder", () => {
  const previous = snapshot({ bidders: [bidder("GA", { committed: true })] });
  const current = snapshot({
    bidders: [
      bidder("GA", { committed: true }),
      bidder("GB", { committed: true, escrowUsdc: 250 }),
    ],
  });

  const diff = diffBidderParticipation(previous, current);

  assert.ok(diff);
  assert.equal(diff.changedBidders, 1);
  assert.deepEqual(diff.counts, { committed: 1, revealed: 0, settled: 0 });
  assert.deepEqual(diff.changes[0], {
    address: "GB",
    isNew: true,
    milestones: ["committed"],
  });
});

test("two milestone changes occurring simultaneously are both reported", () => {
  const previous = snapshot({
    bidders: [
      bidder("GA", { committed: true }),
      bidder("GB", { committed: true }),
    ],
  });
  const current = snapshot({
    bidders: [
      bidder("GA", { committed: true, revealed: true, settled: true }),
      bidder("GB", { committed: true, revealed: true }),
    ],
  });

  const diff = diffBidderParticipation(previous, current);

  assert.ok(diff);
  assert.equal(diff.changedBidders, 2);
  assert.deepEqual(milestonesOf(diff, "GA"), ["revealed", "settled"]);
  assert.deepEqual(milestonesOf(diff, "GB"), ["revealed"]);
  assert.deepEqual(diff.counts, { committed: 0, revealed: 2, settled: 1 });
});

test("a round identity change resets the comparison even when addresses are reused", () => {
  const previous = snapshot({
    roundId: 1,
    bidders: [bidder("GA", { committed: true })],
  });
  const nextRound = snapshot({
    roundId: 2,
    bidders: [bidder("GA", { committed: true, revealed: true, settled: true })],
  });

  assert.equal(diffBidderParticipation(previous, nextRound), null);
  assert.equal(diffBidderParticipation(null, nextRound), null);
  assert.equal(diffBidderParticipation(previous, null), null);
});

test("network and contract changes also reset the comparison", () => {
  const previous = snapshot({
    bidders: [bidder("GA", { committed: true })],
  });
  const otherNetwork = snapshot({
    network: "Stellar Mainnet",
    bidders: [bidder("GA", { committed: true, revealed: true })],
  });
  const otherContract = snapshot({
    contractId: "COTHER",
    bidders: [bidder("GA", { committed: true, revealed: true })],
  });

  assert.equal(diffBidderParticipation(previous, otherNetwork), null);
  assert.equal(diffBidderParticipation(previous, otherContract), null);
  assert.equal(
    sameRoundIdentity(roundIdentityOf(previous), roundIdentityOf(otherNetwork)),
    false,
  );
});

test("changed-only filtering keeps accurate per-milestone counts", () => {
  const previous = snapshot({
    bidders: [
      bidder("GA", { committed: true }),
      bidder("GB", { committed: true }),
      bidder("GC", { committed: true }),
    ],
  });
  const current = snapshot({
    bidders: [
      bidder("GA", { committed: true }),
      bidder("GB", { committed: true, revealed: true }),
      bidder("GC", { committed: true, revealed: true, settled: true }),
    ],
  });

  const diff = diffBidderParticipation(previous, current);

  assert.ok(diff);
  assert.equal(diff.changedBidders, 2);
  assert.deepEqual(diff.counts, { committed: 0, revealed: 2, settled: 1 });
  assert.deepEqual(
    filterBidders(current.bidders, diff, true).map((b) => b.address),
    ["GB", "GC"],
  );
  assert.deepEqual(
    filterBidders(current.bidders, diff, false).map((b) => b.address),
    ["GA", "GB", "GC"],
  );
  assert.deepEqual(
    filterBidders(current.bidders, null, true).map((b) => b.address),
    ["GA", "GB", "GC"],
  );
});

test("a milestone that was already complete is not reported again", () => {
  const previous = snapshot({
    bidders: [bidder("GA", { committed: true, revealed: true })],
  });
  const current = snapshot({
    bidders: [bidder("GA", { committed: true, revealed: true })],
  });

  const diff = diffBidderParticipation(previous, current);

  assert.ok(diff);
  assert.equal(diff.changedBidders, 0);
  assert.deepEqual(diff.counts, { committed: 0, revealed: 0, settled: 0 });
});
