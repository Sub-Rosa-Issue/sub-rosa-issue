// Copyright (c) 2026 Sub Rosa contributors
import { useEffect, useState } from "react";

import { shortAddr, usdc } from "../../lib/format";
import {
  filterBidders,
  roundIdentityOf,
  type BidderMilestone,
  type BidderParticipationChange,
  type BidderParticipationChanges,
} from "../../dashboard/bidder-changes";
import type { DashboardData } from "../../dashboard/types";
import { useBidderChanges } from "../../hooks/useBidderChanges";

const MILESTONE_LABELS: Record<BidderMilestone, string> = {
  committed: "Committed",
  revealed: "Revealed",
  settled: "Settled",
};

function BidderStatusIndicator({
  committed,
  revealed,
  valid,
  settled,
}: {
  committed: boolean;
  revealed: boolean;
  valid: boolean | null;
  settled: boolean;
}) {
  if (settled && valid) return <span className="dashboard-bidder-status success">Winner</span>;
  if (settled && valid === false) return <span className="dashboard-bidder-status neutral">Refunded</span>;
  if (settled) return <span className="dashboard-bidder-status success">Settled</span>;
  if (valid === false) return <span className="dashboard-bidder-status error">Invalid</span>;
  if (revealed) return <span className="dashboard-bidder-status info">Revealed</span>;
  if (committed) return <span className="dashboard-bidder-status warning">Committed</span>;
  return <span className="dashboard-bidder-status neutral">Pending</span>;
}

function BidderChangeBadges({ change }: { change: BidderParticipationChange }) {
  return (
    <div className="dashboard-bidder-change-badges">
      {change.isNew && (
        <span className="dashboard-bidder-change-badge new">New bidder</span>
      )}
      {change.milestones.map((milestone) => (
        <span
          key={milestone}
          className={`dashboard-bidder-change-badge ${milestone}`}
        >
          + {MILESTONE_LABELS[milestone]}
        </span>
      ))}
    </div>
  );
}

function ChangeSummary({
  changes,
  changedOnly,
  onToggle,
}: {
  changes: BidderParticipationChanges;
  changedOnly: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="dashboard-bidder-changes">
      <span className="dashboard-bidder-changes-label">Since last refresh</span>
      <span className="dashboard-bidder-change-count committed">
        Committed +{changes.counts.committed}
      </span>
      <span className="dashboard-bidder-change-count revealed">
        Revealed +{changes.counts.revealed}
      </span>
      <span className="dashboard-bidder-change-count settled">
        Settled +{changes.counts.settled}
      </span>
      <button
        type="button"
        className="dashboard-bidder-filter"
        aria-pressed={changedOnly}
        disabled={changes.changedBidders === 0}
        onClick={onToggle}
      >
        Changed only ({changes.changedBidders})
      </button>
    </div>
  );
}

export function BidderProgressCardView({
  data,
  changes,
}: {
  data: DashboardData;
  changes: BidderParticipationChanges | null;
}) {
  const [changedOnly, setChangedOnly] = useState(false);
  const identity = roundIdentityOf(data);

  useEffect(() => {
    setChangedOnly(false);
  }, [identity.network, identity.contractId, identity.roundId]);

  const { bidders } = data;
  const committed = bidders.filter((b) => b.committed).length;
  const revealed = bidders.filter((b) => b.revealed).length;
  const valid = bidders.filter((b) => b.valid === true).length;
  // Never hide every row when a refresh reports no changes: the filter only
  // applies while the current comparison actually has changed bidders.
  const changedOnlyActive = changedOnly && (changes?.changedBidders ?? 0) > 0;
  const visibleBidders = filterBidders(bidders, changes, changedOnlyActive);
  const changeByAddress = new Map(
    changes?.changes.map((change) => [change.address, change]) ?? [],
  );

  return (
    <section className="dashboard-card bidder-progress-card">
      <header className="dashboard-card-header">
        <h2>Bidder Progress</h2>
        <span className="dashboard-bidder-count">{bidders.length} bidder{bidders.length !== 1 ? "s" : ""}</span>
      </header>

      <div className="dashboard-card-body">
        <div className="dashboard-progress-stats">
          <div className="dashboard-stat">
            <span className="dashboard-stat-value">{committed}</span>
            <span className="dashboard-stat-label">Committed</span>
          </div>
          <div className="dashboard-stat">
            <span className="dashboard-stat-value">{revealed}</span>
            <span className="dashboard-stat-label">Revealed</span>
          </div>
          <div className="dashboard-stat">
            <span className="dashboard-stat-value">{valid}</span>
            <span className="dashboard-stat-label">Valid</span>
          </div>
        </div>

        {changes && (
          <ChangeSummary
            changes={changes}
            changedOnly={changedOnlyActive}
            onToggle={() => setChangedOnly((value) => !value)}
          />
        )}

        {visibleBidders.length > 0 && (
          <div className="dashboard-bidder-table-wrapper">
            <table className="dashboard-bidder-table" aria-label="Bidder progress">
              <thead>
                <tr>
                  <th scope="col">Bidder</th>
                  <th scope="col">Escrow</th>
                  <th scope="col">Bid</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleBidders.map((bidder) => {
                  const change = changeByAddress.get(bidder.address);
                  const rowClasses = [
                    data.round.winner === bidder.address ? "winner-row" : "",
                    change ? "bidder-changed" : "",
                  ].filter(Boolean).join(" ");

                  return (
                    <tr key={bidder.address} className={rowClasses}>
                      <td>
                        <div className="dashboard-bidder-cell">
                          {bidder.label && (
                            <span className="dashboard-bidder-label">{bidder.label}</span>
                          )}
                          <code className="dashboard-bidder-address">
                            {shortAddr(bidder.address, 6)}
                          </code>
                        </div>
                      </td>
                      <td className="dashboard-numeric-cell">
                        {usdc(bidder.escrowUsdc)} USDC
                      </td>
                      <td className="dashboard-numeric-cell">
                        {bidder.revealed && bidder.bidUsdc !== null
                          ? `${usdc(bidder.bidUsdc)} USDC`
                          : "—"}
                      </td>
                      <td>
                        <BidderStatusIndicator
                          committed={bidder.committed}
                          revealed={bidder.revealed}
                          valid={bidder.valid}
                          settled={bidder.settled}
                        />
                        {change && <BidderChangeBadges change={change} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {bidders.length === 0 && (
          <p className="dashboard-empty-message">No bidders yet</p>
        )}

        {bidders.length > 0 && visibleBidders.length === 0 && (
          <p className="dashboard-empty-message">
            No bidder milestones changed since the last refresh
          </p>
        )}
      </div>
    </section>
  );
}

export function BidderProgressCard({ data }: { data: DashboardData }) {
  const changes = useBidderChanges(data);
  return <BidderProgressCardView data={data} changes={changes} />;
}
