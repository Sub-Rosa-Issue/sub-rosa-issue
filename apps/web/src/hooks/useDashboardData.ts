import { useEffect, useState } from "react";
import type { BidState, Round } from "@sub-rosa/sdk";
import {
  SettlementTransitionModel,
  type SettlementPhase,
  type SettlementPublicSnapshot,
  type SettlementTransitionState,
} from "../lib/settlementTransitions";

const ROUND_PHASES: readonly SettlementPhase[] = [
  "Unknown",
  "Open",
  "Revealing",
  "Cleared",
  "Settled",
  "Voided",
];

export interface DashboardLiveRound {
  round: Round;
  bidders: string[];
  bidStates: Record<string, BidState>;
}

export function toSettlementSnapshot(
  live: DashboardLiveRound | null,
  network: string,
  roundId: string | null,
): SettlementPublicSnapshot | null {
  if (!live || roundId == null) return null;
  const rawPhase = live.round.status.tag;
  const phase: SettlementPhase = (ROUND_PHASES as readonly string[]).includes(rawPhase)
    ? (rawPhase as SettlementPhase)
    : "Unknown";
  const revealedCount = Object.values(live.bidStates).filter(
    (state) => state.revealed_value != null,
  ).length;
  return {
    network,
    roundId,
    phase,
    bidderCount: live.bidders.length,
    revealedCount,
    winner: live.round.winner ? String(live.round.winner) : null,
    winningValue:
      live.round.winning_bid != null ? String(live.round.winning_bid) : null,
  };
}

export interface UseDashboardDataOptions {
  live: DashboardLiveRound | null;
  network: string;
  roundId: string | null;
  maxHistory?: number;
}

/**
 * Derives public dashboard data and drives the settlement transition model
 * that powers accessible live announcements.
 */
export function useDashboardData({
  live,
  network,
  roundId,
  maxHistory,
}: UseDashboardDataOptions) {
  const [model] = useState(
    () => new SettlementTransitionModel({ maxHistory }),
  );
  const [settlement, setSettlement] = useState<SettlementTransitionState>(() =>
    model.getState(),
  );

  useEffect(() => {
    setSettlement(model.getState());
    return model.subscribe(setSettlement);
  }, [model]);

  useEffect(() => {
    const snapshot = toSettlementSnapshot(live, network, roundId);
    if (snapshot) model.observe(snapshot);
  }, [model, live, network, roundId]);

  return {
    settlement,
    pauseAnnouncements: () => model.pause(),
    resumeAnnouncements: () => model.resume(),
  };
}
