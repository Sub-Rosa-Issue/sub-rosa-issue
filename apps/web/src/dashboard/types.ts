// Copyright (c) 2026 Sub Rosa contributors
// Types for the monitoring dashboard data structure.

export type RoundStatus = "Open" | "Revealing" | "Cleared" | "Settled" | "Voided";

export type KeeperDryRunPhase =
  | "awaiting-drand"
  | "stale-open"
  | "revealing"
  | "awaiting-clear"
  | "ready-to-clear"
  | "ready-to-settle"
  | "complete";

export interface KeeperAction {
  timestamp: string;
  action: string;
  txHash?: string;
  success: boolean;
}

export interface BidderProgress {
  address: string;
  label?: string;
  committed: boolean;
  revealed: boolean;
  valid: boolean | null;
  settled: boolean;
  escrowUsdc: number;
  bidUsdc: number | null;
}

export type BidderMilestone = "committed" | "revealed" | "settled";

/** Network + contract + round a bidder comparison is scoped to. */
export interface BidderRoundIdentity {
  network: string;
  contractId: string;
  roundId: number;
}

export interface BidderParticipationChange {
  address: string;
  label?: string;
  /** True when the bidder was absent from the previous snapshot. */
  isNew: boolean;
  /** Milestones that flipped from false to true since the previous snapshot. */
  milestones: BidderMilestone[];
}

export interface BidderParticipationChanges {
  /** Bidders with at least one newly completed milestone. */
  changedBidders: number;
  /** How many bidders newly completed each milestone. */
  counts: Record<BidderMilestone, number>;
  /** Changes in current snapshot order, so rows never jump. */
  changes: BidderParticipationChange[];
}

export interface DashboardData {
  meta: {
    contractId: string;
    roundId: number;
    network: string;
    clearingRule: "HighestBid" | "LowestBid";
    fetchedAt: string; // ISO timestamp
  };
  round: {
    status: RoundStatus;
    commitDeadline: number; // unix seconds
    revealDeadline: number; // unix seconds
    revealRound: number; // Drand round R
    winner: string | null;
    winningBid: number | null;
  };
  keeper: {
    currentPhase: KeeperDryRunPhase;
    nextAction: string;
    lastActionAt: string | null;
    actionHistory: KeeperAction[];
  };
  bidders: BidderProgress[];
  settlement: {
    operatorReceivedUsdc: number;
    refundsUsdc: number;
    contractBalance: number;
    note: string;
  } | null;
}

export type DashboardSection =
  | "round-status"
  | "keeper-status"
  | "bidder-progress"
  | "settlement";

export interface PublicRoundSelection {
  roundId: number;
  network: string;
  contractId: string;
  section?: DashboardSection;
  focus?: string;
}

export interface RecentRoundContext {
  roundId: number;
  section: DashboardSection;
  focus?: string;
}
