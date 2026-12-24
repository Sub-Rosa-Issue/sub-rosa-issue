// Copyright (c) 2026 Sub Rosa contributors
import {
  buildSettlementBreakdown,
  formatStroopsUsdc,
} from "../../dashboard/settlement-breakdown";
import type { DashboardData } from "../../dashboard/types";
import { shortAddr, usdc } from "../../lib/format";

function breakdownStatusLabel(status: "balanced" | "gap" | "incomplete"): string {
  if (status === "balanced") return "Balanced in snapshot";
  if (status === "gap") return "Unexplained difference";
  return "Incomplete snapshot";
}

export function SettlementCard({ data }: { data: DashboardData }) {
  const { round, settlement } = data;
  const isVoided = round.status === "Voided";
  const isSettled = round.status === "Settled";

  if (!isSettled && !isVoided) {
    return null;
  }

  const breakdown = buildSettlementBreakdown(data);
  const disclaimerId = `settlement-disclaimer-${data.meta.roundId}`;

  return (
    <section
      key={data.meta.roundId}
      data-round-id={data.meta.roundId}
      className="dashboard-card settlement-card"
      aria-label={`Settlement summary for round ${data.meta.roundId}`}
    >
      <header className="dashboard-card-header">
        <h2>Settlement</h2>
        <span className={`dashboard-settlement-badge ${isVoided ? "voided" : "settled"}`}>
          {isVoided ? "Voided" : "Settled"}
        </span>
      </header>

      <div className="dashboard-card-body">
        {isVoided ? (
          <p className="dashboard-voided-message">
            Round was voided. Refund figures reflect the dashboard snapshot only.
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

        {breakdown.status !== "hidden" && (
          <div
            className={`dashboard-settlement-breakdown status-${breakdown.status}`}
            role="region"
            aria-label={`Settlement breakdown for round ${breakdown.roundId}`}
            aria-describedby={disclaimerId}
          >
            <div className="dashboard-kv-row">
              <span className="dashboard-kv-label">Breakdown status</span>
              <span className="dashboard-kv-value">
                {breakdownStatusLabel(breakdown.status)}
              </span>
            </div>

            {breakdown.status === "incomplete" ? (
              <p className="dashboard-breakdown-missing" role="status">
                Missing or invalid snapshot inputs: {breakdown.missingInputs.join(", ")}.
              </p>
            ) : (
              <dl className="dashboard-breakdown-list">
                <div className="dashboard-kv-row">
                  <dt className="dashboard-kv-label">Public Escrow Total</dt>
                  <dd className="dashboard-kv-value">
                    {formatStroopsUsdc(breakdown.escrowTotalStroops!)} USDC (
                    {breakdown.escrowTotalStroops!.toString()} stroops)
                  </dd>
                </div>
                <div className="dashboard-kv-row">
                  <dt className="dashboard-kv-label">Reported Allocation</dt>
                  <dd className="dashboard-kv-value">
                    {formatStroopsUsdc(breakdown.allocatedTotalStroops!)} USDC (
                    {breakdown.allocatedTotalStroops!.toString()} stroops)
                  </dd>
                </div>
                <div className="dashboard-kv-row">
                  <dt className="dashboard-kv-label">Unexplained Difference</dt>
                  <dd className="dashboard-kv-value">
                    {formatStroopsUsdc(breakdown.differenceStroops!)} USDC (
                    {breakdown.differenceStroops!.toString()} stroops)
                  </dd>
                </div>
              </dl>
            )}

            <p id={disclaimerId} className="dashboard-breakdown-disclaimer">
              {breakdown.disclaimer}
            </p>
          </div>
        )}

        {settlement?.note && (
          <p className="dashboard-settlement-note">{settlement.note}</p>
        )}
      </div>
    </section>
  );
}
