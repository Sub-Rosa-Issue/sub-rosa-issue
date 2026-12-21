// Copyright (c) 2026 Sub Rosa contributors
/**
 * Pure replay projection for the canonical recorded auction trace (#709).
 *
 * Given a validated trace and a selected lifecycle phase, this returns only
 * what an observer could know at that phase:
 *
 * - before `commit`: no bidders yet;
 * - `commit` … `open_reveal`: bidder labels/roles with sealed bids — no bid
 *   amounts, no validity, no winner. Escrow amounts are withheld too: in
 *   the recorded trace escrow equals the bid, so rendering escrow early
 *   would leak the sealed value through the back door;
 * - `reveal_all`: revealed bid amounts and validity, still no winner;
 * - `clear`: the winner, but no settlement amounts yet;
 * - `settle`: winner plus operator/refund/contract-balance amounts.
 *
 * Future lifecycle steps keep their label (so progress is visible) but
 * their detail text is dropped. Nothing from a later phase is present in
 * the projection at all, so a view rendering only the projection cannot
 * leak future data into the DOM or accessible text — including when the
 * user steps backwards from settlement to commitment.
 *
 * The trace is validated with the same health check that gates the
 * evidence page (`assertDemoTrace`); an invalid trace throws instead of
 * producing a projection.
 */
import type { DemoTrace, LifecyclePhase } from "./trace";
import { assertDemoTrace } from "./trace-health-check";

/** Canonical phase order for the recorded auction lifecycle. */
export const TRACE_REPLAY_PHASE_ORDER: readonly LifecyclePhase[] = [
  "create_round",
  "commit",
  "wait_r",
  "open_reveal",
  "reveal_all",
  "clear",
  "settle",
];

const PHASE_RANK: ReadonlyMap<LifecyclePhase, number> = new Map(
  TRACE_REPLAY_PHASE_ORDER.map((phase, index) => [phase, index]),
);

function rankOf(phase: LifecyclePhase): number {
  return PHASE_RANK.get(phase) ?? -1;
}

export interface TraceReplayStep {
  phase: LifecyclePhase;
  label: string;
  /** Detail text for reached phases only; `null` for future phases. */
  detail: string | null;
  status: "done" | "active" | "pending";
}

export interface TraceReplayBidder {
  label: string;
  role: "agent" | "human";
  /** Withheld (`null`) until reveal — see module docstring. */
  escrowUsdc: number | null;
  /** `null` while sealed, and for a bidder who never revealed. */
  bidUsdc: number | null;
  revealed: boolean;
  /** `null` until the reveal phase makes validity knowable. */
  valid: boolean | null;
  /** `null` until the clear phase decides the outcome. */
  winner: boolean | null;
}

export interface TraceReplayOutcome {
  winnerLabel: string;
  winnerAddress: string;
  winningBidUsdc: number | null;
  /** Settlement amounts are `null` until the settle phase. */
  operatorReceivedUsdc: number | null;
  refundsUsdc: number | null;
  contractBalanceFinalUsdc: number | null;
}

export interface TraceReplayProjection {
  phase: LifecyclePhase;
  phaseIndex: number;
  phaseCount: number;
  label: string;
  detail: string;
  steps: TraceReplayStep[];
  bidders: TraceReplayBidder[];
  outcome: TraceReplayOutcome | null;
  /** True once the selected phase is `reveal_all` or later. */
  bidsRevealed: boolean;
  /** True once the selected phase is `clear` or later. */
  outcomeKnown: boolean;
  /** True only at the final `settle` phase. */
  settled: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isFirstPhase: boolean;
  isFinalPhase: boolean;
  recorded: {
    title: string;
    network: string;
    roundId: number;
    recordedAt: string;
  };
}

/**
 * Project `trace` as it was knowable at `selectedPhaseIndex`
 * (an index into `trace.lifecycle`, clamped to the valid range).
 *
 * Throws if the trace fails the demo-trace health check or its lifecycle
 * phases are unknown / out of canonical order, so callers can gate the
 * replay on validation instead of rendering untrusted data.
 */
export function projectTraceReplay(
  trace: DemoTrace,
  selectedPhaseIndex: number,
): TraceReplayProjection {
  assertDemoTrace(trace);

  const lifecycle = trace.lifecycle;
  let previousRank = -1;
  for (const entry of lifecycle) {
    const rank = rankOf(entry.phase);
    if (rank < 0) {
      throw new Error(`unknown lifecycle phase in trace: ${entry.phase}`);
    }
    if (rank <= previousRank) {
      throw new Error(
        `lifecycle phases out of canonical order at: ${entry.phase}`,
      );
    }
    previousRank = rank;
  }

  if (!Number.isFinite(selectedPhaseIndex)) {
    throw new TypeError("selectedPhaseIndex must be a finite number");
  }
  const phaseIndex = Math.min(
    Math.max(Math.trunc(selectedPhaseIndex), 0),
    lifecycle.length - 1,
  );
  const selected = lifecycle[phaseIndex];
  const rank = rankOf(selected.phase);

  const committed = rank >= rankOf("commit");
  const bidsRevealed = rank >= rankOf("reveal_all");
  const outcomeKnown = rank >= rankOf("clear");
  const settled = selected.phase === "settle";

  const steps: TraceReplayStep[] = lifecycle.map((entry, index) => ({
    phase: entry.phase,
    label: entry.label,
    detail: index <= phaseIndex ? entry.detail : null,
    status:
      index < phaseIndex ? "done" : index === phaseIndex ? "active" : "pending",
  }));

  const bidders: TraceReplayBidder[] = committed
    ? trace.bidders.map((bidder) => ({
        label: bidder.label,
        role: bidder.role,
        escrowUsdc: bidsRevealed ? bidder.escrowUsdc : null,
        bidUsdc: bidsRevealed && bidder.revealed ? bidder.bidUsdc : null,
        revealed: bidsRevealed && bidder.revealed,
        valid: bidsRevealed ? bidder.valid : null,
        winner: outcomeKnown ? bidder.winner : null,
      }))
    : [];

  let outcome: TraceReplayOutcome | null = null;
  if (outcomeKnown) {
    const winner =
      trace.bidders.find((bidder) => bidder.winner) ??
      trace.bidders.find(
        (bidder) =>
          bidder.label === trace.keeper.clearWinner ||
          bidder.address === trace.keeper.clearWinner,
      );
    if (winner) {
      outcome = {
        winnerLabel: winner.label,
        winnerAddress: winner.address,
        winningBidUsdc: winner.revealed ? winner.bidUsdc : null,
        operatorReceivedUsdc: settled
          ? trace.settlement.operatorReceivedUsdc
          : null,
        refundsUsdc: settled ? trace.settlement.refundsUsdc : null,
        contractBalanceFinalUsdc: settled
          ? trace.keeper.contractBalanceFinal
          : null,
      };
    }
  }

  return {
    phase: selected.phase,
    phaseIndex,
    phaseCount: lifecycle.length,
    label: selected.label,
    detail: selected.detail,
    steps,
    bidders,
    outcome,
    bidsRevealed,
    outcomeKnown,
    settled,
    canGoBack: phaseIndex > 0,
    canGoForward: phaseIndex < lifecycle.length - 1,
    isFirstPhase: phaseIndex === 0,
    isFinalPhase: phaseIndex === lifecycle.length - 1,
    recorded: {
      title: trace.meta.title,
      network: trace.meta.network,
      roundId: trace.meta.roundId,
      recordedAt: trace.meta.recordedAt,
    },
  };
}
