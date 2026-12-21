// Copyright (c) 2026 Sub Rosa contributors
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { shortAddr, usdc } from "../../lib/format";
import type { DashboardData } from "../../dashboard/types";
import {
  filterBidderDirectory,
  moveBidderSelection,
  paginateBidderDirectory,
  projectBidderDirectory,
  selectedBidderForRound,
} from "../../dashboard/bidder-directory";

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

export function BidderProgressCard({ data }: { data: DashboardData }) {
  const entries = projectBidderDirectory(data);
  const [controls, setControls] = useState({
    roundId: data.meta.roundId,
    query: "",
    page: 0,
  });
  const [selection, setSelection] = useState({
    roundId: data.meta.roundId,
    address: null as string | null,
  });
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | null>(null);
  const currentControls =
    controls.roundId === data.meta.roundId
      ? controls
      : { roundId: data.meta.roundId, query: "", page: 0 };
  const selectedAddress =
    selectedBidderForRound(data.meta.roundId, selection, entries);
  const filtered = filterBidderDirectory(entries, currentControls.query);
  const page = paginateBidderDirectory(filtered, currentControls.page);
  const { entries: bidders } = page;

  useEffect(() => {
    if (
      selection.roundId === data.meta.roundId &&
      selection.address !== null &&
      !entries.some((entry) => entry.address === selection.address)
    ) {
      setSelection({ roundId: data.meta.roundId, address: null });
    }
  }, [data.meta.roundId, entries, selection]);

  useEffect(() => {
    const address = pendingFocus.current;
    if (address) {
      rowButtons.current.get(address)?.focus();
      pendingFocus.current = null;
    }
  }, [page.page, selectedAddress]);

  const committed = entries.filter((b) => b.committed).length;
  const revealed = entries.filter((b) => b.revealed).length;
  const valid = entries.filter((b) => b.valid === true).length;
  const winnerVisible =
    data.round.status === "Cleared" || data.round.status === "Settled";

  function choose(address: string | null) {
    setSelection({ roundId: data.meta.roundId, address });
  }

  function moveSelection(
    direction: "previous" | "next" | "first" | "last",
    current: string | null = selectedAddress,
  ) {
    const moved = moveBidderSelection(filtered, current, direction);
    choose(moved.address);
    setControls({
      roundId: data.meta.roundId,
      query: currentControls.query,
      page: moved.page,
    });
    pendingFocus.current = moved.address;
  }

  function handleSelectionKey(
    event: KeyboardEvent<HTMLButtonElement>,
    address: string,
  ) {
    const direction = {
      ArrowDown: "next",
      ArrowUp: "previous",
      Home: "first",
      End: "last",
    } as const;
    const next = direction[event.key as keyof typeof direction];
    if (next) {
      event.preventDefault();
      moveSelection(next, address);
    }
  }

  return (
    <section className="dashboard-card bidder-progress-card">
      <header className="dashboard-card-header">
        <h2>Bidder Progress</h2>
        <span className="dashboard-bidder-count">{entries.length} bidder{entries.length !== 1 ? "s" : ""}</span>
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

        {entries.length > 0 && (
          <div className="dashboard-bidder-directory-controls">
            <label htmlFor="dashboard-bidder-search">Search bidders</label>
            <input
              id="dashboard-bidder-search"
              type="search"
              value={currentControls.query}
              onChange={(event) => setControls({
                roundId: data.meta.roundId,
                query: event.currentTarget.value,
                page: 0,
              })}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" && filtered.length > 0) {
                  event.preventDefault();
                  moveSelection("first");
                }
              }}
              aria-controls="dashboard-bidder-directory"
            />
            <span className="dashboard-bidder-count" aria-live="polite">
              {page.total} matching bidder{page.total !== 1 ? "s" : ""}
            </span>
          </div>
        )}

        {bidders.length > 0 && (
          <div className="dashboard-bidder-table-wrapper">
            <table
              id="dashboard-bidder-directory"
              className="dashboard-bidder-table"
              aria-label="Bidder directory"
            >
              <thead>
                <tr>
                  <th scope="col">Bidder</th>
                  <th scope="col">Escrow</th>
                  <th scope="col">Bid</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {bidders.map((bidder) => (
                  <tr
                    key={bidder.address}
                    className={[
                      winnerVisible && data.round.winner === bidder.address
                        ? "winner-row"
                        : "",
                      selectedAddress === bidder.address ? "selected-row" : "",
                    ].filter(Boolean).join(" ")}
                  >
                    <td>
                      <button
                        ref={(element) => {
                          if (element) rowButtons.current.set(bidder.address, element);
                          else rowButtons.current.delete(bidder.address);
                        }}
                        type="button"
                        className="dashboard-bidder-select"
                        aria-label={`Select bidder ${bidder.label ?? shortAddr(bidder.address, 6)}`}
                        aria-pressed={selectedAddress === bidder.address}
                        tabIndex={selectedAddress === bidder.address ? 0 : -1}
                        onClick={() => choose(bidder.address)}
                        onKeyDown={(event) => handleSelectionKey(event, bidder.address)}
                      >
                        <span className="dashboard-bidder-cell">
                          {bidder.label && (
                            <span className="dashboard-bidder-label">{bidder.label}</span>
                          )}
                          <code className="dashboard-bidder-address">
                            {shortAddr(bidder.address, 6)}
                          </code>
                        </span>
                      </button>
                    </td>
                    <td className="dashboard-numeric-cell">
                      {usdc(bidder.escrowUsdc)} USDC
                    </td>
                    <td className="dashboard-numeric-cell">
                      {bidder.bidUsdc !== null ? `${usdc(bidder.bidUsdc)} USDC` : "—"}
                    </td>
                    <td>
                      <BidderStatusIndicator
                        committed={bidder.committed}
                        revealed={bidder.revealed}
                        valid={bidder.valid}
                        settled={bidder.settled}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {entries.length > 0 && page.total === 0 && (
          <p className="dashboard-empty-message">No bidders match this search</p>
        )}
        {entries.length === 0 && (
          <p className="dashboard-empty-message">No bidders yet</p>
        )}
        {page.pageCount > 1 && (
          <nav className="dashboard-bidder-pagination" aria-label="Bidder directory pages">
            <button
              type="button"
              className="secondary-action compact"
              onClick={() => setControls({
                ...currentControls,
                page: Math.max(0, page.page - 1),
              })}
              disabled={page.page === 0}
              aria-label="Previous bidder page"
            >
              Previous
            </button>
            <span aria-live="polite">
              Page {page.page + 1} of {page.pageCount}
            </span>
            <button
              type="button"
              className="secondary-action compact"
              onClick={() => setControls({
                ...currentControls,
                page: Math.min(page.pageCount - 1, page.page + 1),
              })}
              disabled={page.page === page.pageCount - 1}
              aria-label="Next bidder page"
            >
              Next
            </button>
          </nav>
        )}
      </div>
    </section>
  );
}
