import {
  useDashboardData,
  type DashboardLiveRound,
} from "../../hooks/useDashboardData";
import { shortAddr } from "../../lib/format";

export function SettlementCard({
  live,
  network,
  roundId,
}: {
  live: DashboardLiveRound | null;
  network: string;
  roundId: string | null;
}) {
  const { settlement, pauseAnnouncements, resumeAnnouncements } =
    useDashboardData({ live, network, roundId });
  const current = settlement.current;

  return (
    <section className="panel settlement-card" aria-labelledby="settlement-card-title">
      <header className="panel-head">
        <h2 id="settlement-card-title">Settlement updates</h2>
        <p>
          Public round state only. Confirmed changes are announced to screen readers.
          Sealed bids and bidder identities stay private.
        </p>
      </header>

      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-relevant="text"
      >
        {settlement.liveMessage}
      </div>

      <div className="settlement-current">
        <div>
          <span>Round</span>
          <strong>{current ? `#${current.roundId}` : "—"}</strong>
        </div>
        <div>
          <span>Phase</span>
          <strong>{current?.phase ?? "Waiting for data"}</strong>
        </div>
        <div>
          <span>Revealed</span>
          <strong>
            {current ? `${current.revealedCount}/${current.bidderCount}` : "—"}
          </strong>
        </div>
        <div>
          <span>Public result</span>
          <strong>
            {current?.winner
              ? `${shortAddr(current.winner, 6)}${
                  current.winningValue != null ? ` · ${current.winningValue}` : ""
                }`
              : "—"}
          </strong>
        </div>
      </div>

      <div className="settlement-controls">
        <button
          type="button"
          className="ghost-action"
          aria-pressed={settlement.paused}
          onClick={() =>
            settlement.paused ? resumeAnnouncements() : pauseAnnouncements()
          }
        >
          {settlement.paused ? "Resume announcements" : "Pause announcements"}
        </button>
        <span className="muted">
          {settlement.paused
            ? "Announcements paused. Updates are still listed below."
            : "Announcements on."}
        </span>
      </div>

      <ol className="settlement-history" aria-label="Settlement update history">
        {settlement.history.length === 0 ? (
          <li className="muted">No public settlement updates yet.</li>
        ) : (
          settlement.history.map((entry) => (
            <li key={entry.id}>
              <span className="settlement-history-time">
                {new Date(entry.at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
              <span>{entry.message}</span>
            </li>
          ))
        )}
      </ol>
// Copyright (c) 2026 Sub Rosa contributors
import { shortAddr, usdc } from "../../lib/format";
import type { DashboardData } from "../../dashboard/types";

export function SettlementCard({ data }: { data: DashboardData }) {
  const { round, settlement } = data;
  const isVoided = round.status === "Voided";
  const isSettled = round.status === "Settled";

  if (!isSettled && !isVoided) {
    return null;
  }

  return (
    <section className="dashboard-card settlement-card">
      <header className="dashboard-card-header">
        <h2>Settlement</h2>
        <span className={`dashboard-settlement-badge ${isVoided ? "voided" : "settled"}`}>
          {isVoided ? "Voided" : "Settled"}
        </span>
      </header>

      <div className="dashboard-card-body">
        {isVoided ? (
          <p className="dashboard-voided-message">
            Round was voided. All escrow has been refunded to bidders.
          </p>
        ) : (
          <>
            {round.winner && (
              <div className="dashboard-winner-section">
                <div className="dashboard-kv-row">
                  <span className="dashboard-kv-label">Winner</span>
                  <code className="dashboard-kv-value truncate">
                    {shortAddr(round.winner, 8)}
                  </code>
                </div>
                {round.winningBid !== null && (
                  <div className="dashboard-kv-row">
                    <span className="dashboard-kv-label">Winning Bid</span>
                    <span className="dashboard-kv-value highlight">
                      {usdc(round.winningBid)} USDC
                    </span>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {settlement && (
          <div className="dashboard-settlement-stats">
            <div className="dashboard-stat">
              <span className="dashboard-stat-value">{usdc(settlement.operatorReceivedUsdc)}</span>
              <span className="dashboard-stat-label">Operator Received (USDC)</span>
            </div>
            <div className="dashboard-stat">
              <span className="dashboard-stat-value">{usdc(settlement.refundsUsdc)}</span>
              <span className="dashboard-stat-label">Refunds (USDC)</span>
            </div>
            <div className="dashboard-stat">
              <span className="dashboard-stat-value">{usdc(settlement.contractBalance)}</span>
              <span className="dashboard-stat-label">Contract Balance (USDC)</span>
            </div>
          </div>
        )}

        {settlement?.note && (
          <p className="dashboard-settlement-note">{settlement.note}</p>
        )}
      </div>
    </section>
  );
}
