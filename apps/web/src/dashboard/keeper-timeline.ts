// Copyright (c) 2026 Sub Rosa contributors
//
// Projection of the keeper's action history into a timeline of attempt groups.
// A group is a run of consecutive attempts of the same action, in time order, so
// a failure followed by a later success reads as one recovered action instead of
// two unrelated lines. Pure: no DOM, no clock.

import type { KeeperAction } from "./types";

export type AttemptTimeKind =
  /** A usable ISO timestamp. */
  | "valid"
  /** The timestamp could not be parsed; the attempt keeps its recorded place. */
  | "invalid";

export interface KeeperAttempt {
  /** Stable within a history: the position in the input array. */
  id: string;
  /** 1-based attempt number within its group. */
  attempt: number;
  /** The timestamp exactly as recorded. */
  timestamp: string;
  timeKind: AttemptTimeKind;
  success: boolean;
  /** The recorded transaction hash, or null when none was recorded. */
  txHash: string | null;
  /**
   * True when the previous attempt of this group carries the identical
   * timestamp, so their order comes from the record, not from time.
   */
  sameTimeAsPrevious: boolean;
}

export type KeeperGroupStatus =
  /** Every attempt succeeded. */
  | "succeeded"
  /** An earlier attempt failed and the latest one succeeded. */
  | "recovered"
  /** The latest attempt failed. */
  | "failed";

export interface KeeperActionGroup {
  /**
   * Identifies the group by its first attempt, so appending later attempts to a
   * group never changes its key (and never collapses an expanded row).
   */
  key: string;
  action: string;
  status: KeeperGroupStatus;
  attempts: KeeperAttempt[];
  failedCount: number;
  firstTimestamp: string;
  lastTimestamp: string;
}

interface Indexed {
  index: number;
  entry: KeeperAction;
  time: number;
}

function parseTime(timestamp: string): number {
  const time = Date.parse(timestamp);
  return Number.isNaN(time) ? Number.NaN : time;
}

/**
 * Chronological order, oldest first. Entries with identical timestamps keep
 * their recorded order. Entries whose timestamp cannot be parsed keep their
 * recorded order and sort after every dated entry, never silently dropped.
 */
function chronological(history: readonly KeeperAction[]): Indexed[] {
  return history
    .map((entry, index) => ({ index, entry, time: parseTime(entry.timestamp) }))
    .sort((a, b) => {
      const aBad = Number.isNaN(a.time);
      const bBad = Number.isNaN(b.time);
      if (aBad !== bBad) return aBad ? 1 : -1;
      if (!aBad && a.time !== b.time) return a.time - b.time;
      return a.index - b.index;
    });
}

function statusOf(attempts: KeeperAttempt[]): KeeperGroupStatus {
  const last = attempts[attempts.length - 1]!;
  if (!last.success) return "failed";
  return attempts.some((a) => !a.success) ? "recovered" : "succeeded";
}

export function buildKeeperTimeline(history: readonly KeeperAction[]): KeeperActionGroup[] {
  const groups: KeeperActionGroup[] = [];
  const keyCounts = new Map<string, number>();
  let open: { action: string; items: Indexed[] } | null = null;
  const runs: Array<{ action: string; items: Indexed[] }> = [];

  for (const item of chronological(history)) {
    if (open && open.action === item.entry.action) {
      open.items.push(item);
    } else {
      open = { action: item.entry.action, items: [item] };
      runs.push(open);
    }
  }

  for (const run of runs) {
    const first = run.items[0]!;
    // Two groups can start on the same action and timestamp; number them so keys
    // stay unique and stay the same when later attempts arrive.
    const base = `${run.action}@${first.entry.timestamp}`;
    const ordinal = keyCounts.get(base) ?? 0;
    keyCounts.set(base, ordinal + 1);

    const attempts: KeeperAttempt[] = run.items.map((item, i) => {
      const previous = i > 0 ? run.items[i - 1]! : null;
      return {
        id: String(item.index),
        attempt: i + 1,
        timestamp: item.entry.timestamp,
        timeKind: Number.isNaN(item.time) ? "invalid" : "valid",
        success: item.entry.success,
        txHash: item.entry.txHash && item.entry.txHash.trim() !== "" ? item.entry.txHash : null,
        sameTimeAsPrevious: previous !== null && previous.entry.timestamp === item.entry.timestamp,
      };
    });

    groups.push({
      key: `${base}#${ordinal}`,
      action: run.action,
      status: statusOf(attempts),
      attempts,
      failedCount: attempts.filter((a) => !a.success).length,
      firstTimestamp: attempts[0]!.timestamp,
      lastTimestamp: attempts[attempts.length - 1]!.timestamp,
    });
  }

  return groups;
}

export interface KeeperTimelineFilter {
  query: string;
  failuresOnly: boolean;
}

/**
 * Filter whole groups. A group is kept or dropped as a unit, so a recovered
 * group still shows the failures that preceded its success when "failures only"
 * is on, and the search never trims a group's attempts.
 */
export function filterKeeperTimeline(
  groups: readonly KeeperActionGroup[],
  filter: KeeperTimelineFilter,
): KeeperActionGroup[] {
  const query = filter.query.trim().toLowerCase();
  return groups.filter((group) => {
    if (filter.failuresOnly && group.failedCount === 0) return false;
    if (query === "") return true;
    if (group.action.toLowerCase().includes(query)) return true;
    return group.attempts.some((a) => a.txHash !== null && a.txHash.toLowerCase().includes(query));
  });
}

export interface ExpansionState {
  /** The round the expanded keys belong to. */
  roundKey: string;
  expanded: readonly string[];
}

export const initialExpansion = (roundKey: string): ExpansionState => ({ roundKey, expanded: [] });

/** The keys that are expanded for this round. A different round has none. */
export function expandedKeys(state: ExpansionState, roundKey: string): ReadonlySet<string> {
  return state.roundKey === roundKey ? new Set(state.expanded) : new Set();
}

export function toggleExpansion(
  state: ExpansionState,
  roundKey: string,
  groupKey: string,
): ExpansionState {
  const current = expandedKeys(state, roundKey);
  if (current.has(groupKey)) current.delete(groupKey);
  else current.add(groupKey);
  return { roundKey, expanded: [...current] };
}

export type TimelineNavKey = "ArrowDown" | "ArrowUp" | "Home" | "End";

/** Index of the header to focus next, clamped to the visible rows. */
export function nextFocusIndex(key: TimelineNavKey, current: number, count: number): number {
  if (count <= 0) return -1;
  switch (key) {
    case "ArrowDown":
      return Math.min(current + 1, count - 1);
    case "ArrowUp":
      return Math.max(current - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
  }
}
