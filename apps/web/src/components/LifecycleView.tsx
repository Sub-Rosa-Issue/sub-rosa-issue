// Copyright (c) 2026 Sub Rosa contributors
import { useMemo, useState, type KeyboardEvent } from "react";
import type { RoundStatus } from "@sub-rosa/sdk";
import { phaseIcon, usdc } from "../lib/format";
import { lifecycleStepFromStatus, type LifecycleStep } from "../lib/round-phase";
import type { DemoTrace } from "../demo/trace";
import {
  projectTraceReplay,
  type TraceReplayBidder,
  type TraceReplayProjection,
} from "../demo/trace-replay";

// ---------------------------------------------------------------------------
// Static step definitions — labels and details never change with phase.
// Used by the live/status view; the recorded-trace replay below derives its
// steps from the trace projection instead.
// ---------------------------------------------------------------------------

interface StepDef {
  key: LifecycleStep;
  label: string;
  detail: string;
}

const STEPS: StepDef[] = [
  {
    key: "commit",
    label: "Commit",
    detail: "Bidders lock escrow and submit a sealed (tlock-encrypted) bid.",
  },
  {
    key: "reveal",
    label: "Reveal",
    detail:
      "Drand publishes round R. The keeper submits the BLS signature; the contract verifies on-chain and decrypts all bids simultaneously.",
  },
  {
    key: "settle",
    label: "Settle",
    detail:
      "Contract clears the winner, pays the operator, and refunds all other bidders. Balance returns to zero.",
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stepStatus(
  key: LifecycleStep,
  activeStep: LifecycleStep | null,
): "done" | "active" | "pending" {
  if (activeStep === null) return "pending";
  const activeIndex = STEPS.findIndex((s) => s.key === activeStep);
  const thisIndex = STEPS.findIndex((s) => s.key === key);
  if (thisIndex < activeIndex) return "done";
  if (thisIndex === activeIndex) return "active";
  return "pending";
}

// ---------------------------------------------------------------------------
// Recorded-trace replay (#709)
// ---------------------------------------------------------------------------

export interface LifecycleReplayProps {
  /** The canonical recorded trace to replay, one phase at a time. */
  trace: DemoTrace;
  /**
   * Trace health gate (see useTraceHealth). When false — or when the trace
   * fails validation in the projection — no replay controls or trace data
   * are rendered at all.
   */
  healthy?: boolean;
  /** Controlled selected phase index into `trace.lifecycle`. */
  phaseIndex?: number;
  onPhaseIndexChange?: (phaseIndex: number) => void;
  /** Starting phase for the uncontrolled replay. Defaults to the first. */
  initialPhaseIndex?: number;
}

function bidderStatusText(
  bidder: TraceReplayBidder,
  projection: TraceReplayProjection,
): string {
  if (bidder.winner === true) return "Winner";
  if (projection.settled && bidder.winner === false) return "Refunded";
  if (bidder.revealed) return bidder.valid ? "Revealed · valid" : "Revealed · invalid";
  if (projection.bidsRevealed) return "Not revealed";
  return "Sealed commitment";
}

function bidderBidText(
  bidder: TraceReplayBidder,
  projection: TraceReplayProjection,
): string {
  if (bidder.bidUsdc != null) return `${usdc(bidder.bidUsdc)} USDC`;
  return projection.bidsRevealed ? "Not revealed" : "Sealed";
}

function TraceReplayView({
  trace,
  healthy = true,
  phaseIndex,
  onPhaseIndexChange,
  initialPhaseIndex = 0,
}: LifecycleReplayProps) {
  const [uncontrolledIndex, setUncontrolledIndex] = useState(initialPhaseIndex);
  const selectedIndex = phaseIndex ?? uncontrolledIndex;

  const projection = useMemo<TraceReplayProjection | null>(() => {
    if (!healthy) return null;
    try {
      return projectTraceReplay(trace, selectedIndex);
    } catch {
      // Failed trace check: render no replay and none of the trace data.
      return null;
    }
  }, [trace, healthy, selectedIndex]);

  if (!projection) {
    return (
      <section
        className="panel lifecycle-panel"
        data-testid="trace-replay-unavailable"
      >
        <header className="panel-head">
          <p className="eyebrow">Recorded data · trace replay</p>
          <h2>Replay unavailable</h2>
        </header>
        <p className="lifecycle-error-message" role="alert">
          The recorded trace failed its health check, so the replay cannot be
          shown.
        </p>
      </section>
    );
  }

  const goToPhase = (nextIndex: number) => {
    const clamped = Math.min(
      Math.max(nextIndex, 0),
      projection.phaseCount - 1,
    );
    if (phaseIndex === undefined) setUncontrolledIndex(clamped);
    onPhaseIndexChange?.(clamped);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        goToPhase(projection.phaseIndex - 1);
        break;
      case "ArrowRight":
        event.preventDefault();
        goToPhase(projection.phaseIndex + 1);
        break;
      case "Home":
        event.preventDefault();
        goToPhase(0);
        break;
      case "End":
        event.preventDefault();
        goToPhase(projection.phaseCount - 1);
        break;
      default:
        break;
    }
  };

  const { outcome } = projection;

  return (
    <section
      className="panel lifecycle-panel trace-replay"
      aria-label="Recorded auction trace replay"
      data-testid="trace-replay"
      data-phase={projection.phase}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <header className="panel-head cinematic-head">
        <p className="eyebrow">Recorded data · trace replay</p>
        <h2>Replay the recorded round, one phase at a time.</h2>
        <p className="muted">
          Read-only replay of recorded data — {projection.recorded.network}{" "}
          round {projection.recorded.roundId}, recorded{" "}
          {projection.recorded.recordedAt.slice(0, 10)}. This is not a live
          round; stepping backwards removes later amounts and outcome info
          from the page.
        </p>
      </header>

      <div
        className="trace-replay-controls"
        role="group"
        aria-label="Replay controls"
      >
        <button
          type="button"
          className="btn"
          aria-label="Previous phase"
          aria-disabled={!projection.canGoBack}
          onClick={() => projection.canGoBack && goToPhase(projection.phaseIndex - 1)}
        >
          ← Previous
        </button>
        <button
          type="button"
          className="btn ghost"
          aria-label="Restart replay"
          aria-disabled={projection.isFirstPhase}
          onClick={() => !projection.isFirstPhase && goToPhase(0)}
        >
          Restart
        </button>
        <button
          type="button"
          className="btn primary"
          aria-label="Next phase"
          aria-disabled={!projection.canGoForward}
          onClick={() => projection.canGoForward && goToPhase(projection.phaseIndex + 1)}
        >
          Next →
        </button>
        <p className="trace-replay-indicator" aria-live="polite">
          Phase {projection.phaseIndex + 1} of {projection.phaseCount}:{" "}
          {projection.label}
        </p>
      </div>
      <p className="muted trace-replay-keys">
        Keyboard: Left and Right arrow keys move one phase, Home restarts,
        End jumps to the final phase.
      </p>

      <ol className="lifecycle">
        {projection.steps.map((step, index) => (
          <li
            key={step.phase}
            className={`lifecycle-step ${step.status}`}
            data-step={step.phase}
            data-status={step.status}
            aria-current={step.status === "active" ? "step" : undefined}
          >
            <span className="lifecycle-index">
              {String(index + 1).padStart(2, "0")}
            </span>
            <span className="lifecycle-icon">{phaseIcon(step.status)}</span>
            <div>
              <strong>{step.label}</strong>
              {step.detail ? <p>{step.detail}</p> : null}
            </div>
          </li>
        ))}
      </ol>

      <div
        className="trace-replay-summary"
        aria-label="Bidder and outcome summary"
      >
        <h3>Bidders at this phase</h3>
        {projection.bidders.length === 0 ? (
          <p className="muted">No bidders have committed yet.</p>
        ) : (
          <ul className="trace-replay-bidders">
            {projection.bidders.map((bidder) => (
              <li key={bidder.label} className="trace-replay-bidder">
                <span className="trace-replay-bidder-label">
                  <strong>{bidder.label}</strong>{" "}
                  <span className="muted">({bidder.role})</span>
                </span>
                <span className="trace-replay-bidder-bid">
                  {bidderBidText(bidder, projection)}
                </span>
                <span className="trace-replay-bidder-status">
                  {bidderStatusText(bidder, projection)}
                </span>
              </li>
            ))}
          </ul>
        )}

        {outcome ? (
          <div className="trace-replay-outcome">
            <h3>Outcome</h3>
            <dl>
              <div>
                <dt>Winner</dt>
                <dd>{outcome.winnerLabel}</dd>
              </div>
              {outcome.winningBidUsdc != null ? (
                <div>
                  <dt>Winning bid</dt>
                  <dd>{usdc(outcome.winningBidUsdc)} USDC</dd>
                </div>
              ) : null}
              {outcome.operatorReceivedUsdc != null ? (
                <div>
                  <dt>Operator received</dt>
                  <dd>{usdc(outcome.operatorReceivedUsdc)} USDC</dd>
                </div>
              ) : null}
              {outcome.refundsUsdc != null ? (
                <div>
                  <dt>Refunds</dt>
                  <dd>{usdc(outcome.refundsUsdc)} USDC</dd>
                </div>
              ) : null}
              {outcome.contractBalanceFinalUsdc != null ? (
                <div>
                  <dt>Contract balance</dt>
                  <dd>{usdc(outcome.contractBalanceFinalUsdc)} USDC</dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export interface LifecycleViewProps {
  /** SDK RoundStatus — the single source of truth for which step is active. */
  status: RoundStatus;
  /**
   * When provided, render the read-only recorded-trace replay instead of
   * the status-driven lifecycle. Live round controls elsewhere are
   * unaffected; without `replay` the view behaves exactly as before.
   */
  replay?: LifecycleReplayProps;
}

export function LifecycleView({ status, replay }: LifecycleViewProps) {
  if (replay) {
    return <TraceReplayView {...replay} />;
  }

  const { step, error, settleDisabled } = lifecycleStepFromStatus(status);

  if (error) {
    return (
      <section className="panel lifecycle-panel" data-testid="lifecycle-error">
        <header className="panel-head">
          <p className="eyebrow">Lifecycle</p>
          <h2>Round phase unknown</h2>
        </header>
        <p className="lifecycle-error-message">
          The round status reported by the keeper is{" "}
          <strong>{status}</strong>. This may mean the round was never created
          on-chain or the keeper has not yet resolved it. Check the contract ID
          and round ID.
        </p>
      </section>
    );
  }

  return (
    <section className="panel lifecycle-panel">
      <header className="panel-head cinematic-head">
        <p className="eyebrow">Cinematic lifecycle</p>
        <h2>One sealed round, opened for everyone at once.</h2>
      </header>

      <ol className="lifecycle">
        {STEPS.map((def, index) => {
          const status = stepStatus(def.key, step);
          const isSettleDisabledStep = def.key === "settle" && settleDisabled;
          return (
            <li
              key={def.key}
              className={`lifecycle-step ${status}${isSettleDisabledStep ? " disabled" : ""}`}
              aria-disabled={isSettleDisabledStep ? "true" : undefined}
              data-step={def.key}
              data-status={status}
            >
              <span className="lifecycle-index">
                {String(index + 1).padStart(2, "0")}
              </span>
              <span className="lifecycle-icon">{phaseIcon(status)}</span>
              <div>
                <strong>{def.label}</strong>
                <p>{def.detail}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
