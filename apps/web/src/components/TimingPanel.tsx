// Copyright (c) 2026 Sub Rosa contributors
// Compact timing panel for the live round view (issue #725). It surfaces
// commit and reveal deadlines as upcoming, elapsed or stale, warns when the
// local clock jumped, and offers a manual refresh. It never changes the
// contract phase or which actions are allowed: those stay authoritative in
// the round status.
import { useCallback } from "react";

import { useRoundTiming } from "../hooks/useRoundTiming";
import type { Deadline } from "../lib/live-timing";
import { formatDuration } from "../lib/format";

export interface TimingPanelProps {
  /** Deadlines known for the current round, e.g. commit and reveal. */
  deadlines: readonly Deadline[];
  /** Re-read the clock and deadlines from the source. */
  onRefresh?: () => void;
  pollMs?: number;
  disabled?: boolean;
  /** Wall clock source. Defaults to Date.now. Injected for tests. */
  now?: () => number;
  /** Document to observe. Defaults to the global document. Injected for tests. */
  document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case "upcoming":
      return "upcoming";
    case "elapsed":
      return "elapsed";
    case "stale":
      return "stale";
    default:
      return phase;
  }
}

export function TimingPanel({
  deadlines,
  onRefresh,
  pollMs = 1_000,
  disabled = false,
  now,
  document: injectedDocument,
}: TimingPanelProps) {
  const { views, clockJump, hidden, needsRefresh } = useRoundTiming({
    deadlines,
    pollMs,
    enabled: !disabled,
    now,
    document: injectedDocument,
  });

  const refresh = useCallback(() => {
    onRefresh?.();
  }, [onRefresh]);

  return (
    <section className="timing-panel" aria-label="Round timing" data-testid="timing-panel">
      <header className="timing-panel-head">
        <strong>Timing</strong>
        <button type="button" onClick={refresh} disabled={disabled}>
          Refresh
        </button>
      </header>

      {clockJump ? (
        <p className="timing-warning" role="status">
          Clock jumped {clockJump.deltaMs > 0 ? "+" : ""}
          {clockJump.deltaMs} ms. Deadlines may be off; refresh to re-read.
        </p>
      ) : null}

      {hidden ? <p className="timing-hint">Tab hidden. Timing refreshes when it is visible again.</p> : null}
      {needsRefresh && !clockJump ? (
        <p className="timing-hint">Deadline changed. Refresh to re-read.</p>
      ) : null}

      <ul className="timing-list">
        {views.map((view) => (
          <li key={view.deadline.id} data-phase={view.phase} data-clock-unreliable={view.clockUnreliable}>
            <span className="timing-id">{view.deadline.id}</span>
            <span className="timing-phase">{phaseLabel(view.phase)}</span>
            <span className="timing-delta">
              {view.phase === "upcoming"
                ? `in ${formatDuration(view.secondsRemaining)}`
                : view.phase === "elapsed"
                  ? "elapsed"
                  : "stale"}
            </span>
            {view.clockUnreliable ? <span className="timing-unreliable">clock unreliable</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}