// Copyright (c) 2026 Sub Rosa contributors
import type { BidderProgress, DashboardData } from "./types";

export const BIDDER_DIRECTORY_PAGE_SIZE = 10;

export type BidderDirectoryEntry = BidderProgress;

export interface BidderDirectoryPage {
  entries: BidderDirectoryEntry[];
  page: number;
  pageCount: number;
  total: number;
}

export interface BidderSelection {
  roundId: number;
  address: string | null;
}

function compareText(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left < right ? -1 : left > right ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

/** Project only values that are public in the round's current lifecycle phase. */
export function projectBidderDirectory(data: DashboardData): BidderDirectoryEntry[] {
  const status = data.round.status;
  const revealValuesVisible =
    status === "Revealing" || status === "Cleared" || status === "Settled";
  const validityVisible = status === "Cleared" || status === "Settled";
  const settlementVisible = status === "Settled" || status === "Voided";

  return data.bidders
    .map((bidder) => {
      const entry: BidderDirectoryEntry = {
        address: bidder.address,
        committed: bidder.committed,
        revealed: revealValuesVisible && bidder.revealed,
        valid: validityVisible ? bidder.valid : null,
        settled: settlementVisible && bidder.settled,
        escrowUsdc: bidder.escrowUsdc,
        bidUsdc:
          revealValuesVisible && bidder.revealed ? bidder.bidUsdc : null,
      };
      if (bidder.label !== undefined) entry.label = bidder.label;
      return entry;
    })
    .sort((a, b) =>
      compareText(a.label ?? a.address, b.label ?? b.address) ||
      compareText(a.address, b.address),
    );
}

export function filterBidderDirectory(
  entries: readonly BidderDirectoryEntry[],
  query: string,
): BidderDirectoryEntry[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...entries];
  return entries.filter((entry) =>
    `${entry.address}\n${entry.label ?? ""}`.toLowerCase().includes(normalized),
  );
}

export function paginateBidderDirectory(
  entries: readonly BidderDirectoryEntry[],
  requestedPage: number,
  pageSize = BIDDER_DIRECTORY_PAGE_SIZE,
): BidderDirectoryPage {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new RangeError("pageSize must be a positive safe integer");
  }
  if (!Number.isFinite(requestedPage)) {
    throw new RangeError("requestedPage must be finite");
  }
  const pageCount = Math.ceil(entries.length / pageSize);
  const page = pageCount === 0
    ? 0
    : Math.max(0, Math.min(Math.trunc(requestedPage), pageCount - 1));
  const start = page * pageSize;
  return {
    entries: entries.slice(start, start + pageSize),
    page,
    pageCount,
    total: entries.length,
  };
}

export function reconcileSelectedBidder(
  selectedAddress: string | null,
  entries: readonly BidderDirectoryEntry[],
): string | null {
  return selectedAddress !== null &&
    entries.some((entry) => entry.address === selectedAddress)
    ? selectedAddress
    : null;
}

export function selectedBidderForRound(
  roundId: number,
  selection: BidderSelection,
  entries: readonly BidderDirectoryEntry[],
): string | null {
  if (selection.roundId !== roundId) return null;
  return reconcileSelectedBidder(selection.address, entries);
}

export function moveBidderSelection(
  entries: readonly BidderDirectoryEntry[],
  selectedAddress: string | null,
  direction: "previous" | "next" | "first" | "last",
): { address: string | null; page: number } {
  if (entries.length === 0) return { address: null, page: 0 };
  const current = entries.findIndex((entry) => entry.address === selectedAddress);
  const index =
    direction === "first"
      ? 0
      : direction === "last"
        ? entries.length - 1
        : direction === "next"
          ? Math.min(current < 0 ? 0 : current + 1, entries.length - 1)
          : Math.max(current < 0 ? 0 : current - 1, 0);
  return {
    address: entries[index]!.address,
    page: Math.floor(index / BIDDER_DIRECTORY_PAGE_SIZE),
  };
}
