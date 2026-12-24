// Copyright (c) 2026 Sub Rosa contributors
// Compare consecutive dashboard snapshots so observers can see which bidders
// reached a new milestone since the previous refresh.
//
// Comparisons are keyed by bidder address and scoped to one round identity
// (network + contract + round), so a reordered table never looks like a change
// and a new round never inherits the previous round's history. Only the
// participation booleans are read — sealed bid values are never inspected.

import type {
  BidderMilestone,
  BidderParticipationChange,
  BidderParticipationChanges,
  BidderProgress,
  BidderRoundIdentity,
  DashboardData,
} from "./types";

export type {
  BidderMilestone,
  BidderParticipationChange,
  BidderParticipationChanges,
  BidderRoundIdentity,
};

export const BIDDER_MILESTONES: readonly BidderMilestone[] = [
  "committed",
  "revealed",
  "settled",
];

export function roundIdentityOf(data: DashboardData): BidderRoundIdentity {
  return {
    network: data.meta.network,
    contractId: data.meta.contractId,
    roundId: data.meta.roundId,
  };
}

export function sameRoundIdentity(
  a: BidderRoundIdentity,
  b: BidderRoundIdentity,
): boolean {
  return (
    a.network === b.network &&
    a.contractId === b.contractId &&
    a.roundId === b.roundId
  );
}

function milestoneCompleted(
  bidder: BidderProgress,
  milestone: BidderMilestone,
): boolean {
  return bidder[milestone];
}

/**
 * Diff bidder participation between two dashboard snapshots.
 *
 * Returns `null` when there is no usable baseline: either snapshot is missing
 * or the two snapshots describe different networks, contracts or rounds. The
 * caller uses `null` to reset its comparison state instead of reporting the
 * new round's bidders as freshly changed.
 */
export function diffBidderParticipation(
  previous: DashboardData | null,
  current: DashboardData | null,
): BidderParticipationChanges | null {
  if (!previous || !current) return null;
  if (!sameRoundIdentity(roundIdentityOf(previous), roundIdentityOf(current))) {
    return null;
  }

  const before = new Map(previous.bidders.map((bidder) => [bidder.address, bidder]));
  const changes: BidderParticipationChange[] = [];
  const counts: Record<BidderMilestone, number> = {
    committed: 0,
    revealed: 0,
    settled: 0,
  };

  for (const bidder of current.bidders) {
    const prior = before.get(bidder.address);
    const milestones = BIDDER_MILESTONES.filter(
      (milestone) =>
        milestoneCompleted(bidder, milestone) &&
        !(prior ? milestoneCompleted(prior, milestone) : false),
    );
    if (milestones.length === 0) continue;

    for (const milestone of milestones) {
      counts[milestone] += 1;
    }
    changes.push({
      address: bidder.address,
      ...(bidder.label ? { label: bidder.label } : {}),
      isNew: prior === undefined,
      milestones,
    });
  }

  return { changedBidders: changes.length, counts, changes };
}

/** Addresses with at least one newly completed milestone. */
export function changedBidderAddresses(
  changes: BidderParticipationChanges | null,
): Set<string> {
  return new Set(changes?.changes.map((change) => change.address) ?? []);
}

/**
 * Apply the dashboard's changed-only filter. Without a comparison baseline
 * every bidder is shown, preserving the card's existing behaviour.
 */
export function filterBidders(
  bidders: BidderProgress[],
  changes: BidderParticipationChanges | null,
  changedOnly: boolean,
): BidderProgress[] {
  if (!changedOnly || !changes) return bidders;
  const addresses = changedBidderAddresses(changes);
  return bidders.filter((bidder) => addresses.has(bidder.address));
}
