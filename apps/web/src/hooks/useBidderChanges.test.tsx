// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { BidderParticipationChanges } from "../dashboard/bidder-changes";
import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import type { BidderProgress, DashboardData } from "../dashboard/types";
import { useBidderChanges } from "./useBidderChanges";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

function snapshot(roundId: number, bidders: BidderProgress[]): DashboardData {
  return {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, roundId },
    bidders,
  };
}

test("the hook compares consecutive snapshots and resets when the round changes", async () => {
  let latest: BidderParticipationChanges | null = null;
  const readLatest = (): BidderParticipationChanges | null => latest;

  function Harness({ data }: { data: DashboardData }) {
    latest = useBidderChanges(data);
    return null;
  }

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      createElement(Harness, {
        data: snapshot(1, [bidder("GA", { committed: true })]),
      }),
    );
  });
  assert.equal(latest, null, "the first snapshot has no baseline");

  await act(async () => {
    renderer.update(
      createElement(Harness, {
        data: snapshot(1, [
          bidder("GB", { committed: true }),
          bidder("GA", { committed: true }),
        ]),
      }),
    );
  });
  const afterNewBidder = readLatest();
  assert.ok(afterNewBidder);
  assert.equal(afterNewBidder.changedBidders, 1, "the new bidder is a change");
  assert.deepEqual(afterNewBidder.changes[0]?.milestones, ["committed"]);

  await act(async () => {
    renderer.update(
      createElement(Harness, {
        data: snapshot(2, [
          bidder("GA", { committed: true, revealed: true, settled: true }),
          bidder("GB", { committed: true, revealed: true }),
        ]),
      }),
    );
  });
  assert.equal(latest, null, "a new round resets the comparison");

  await act(async () => {
    renderer.update(
      createElement(Harness, {
        data: snapshot(2, [
          bidder("GA", { committed: true, revealed: true, settled: true }),
          bidder("GB", { committed: true, revealed: true }),
        ]),
      }),
    );
  });
  const withinNewRound = readLatest();
  assert.ok(withinNewRound);
  assert.equal(withinNewRound.changedBidders, 0, "no changes within the new round");
});
