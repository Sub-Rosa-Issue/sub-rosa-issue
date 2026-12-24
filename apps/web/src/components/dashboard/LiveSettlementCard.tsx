import {
  useSettlementAnnouncements,
  type DashboardLiveRound,
} from "../../hooks/useSettlementAnnouncements";
import { shortAddr } from "../../lib/format";

export function LiveSettlementCard({
  live,
  network,
  roundId,
}: {
  live: DashboardLiveRound | null;
  network: string;
  roundId: string | null;
}) {
  const { settlement, pauseAnnouncements, resumeAnnouncements } =
    useSettlementAnnouncements({ live, network, roundId });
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
    </section>
  );
}
