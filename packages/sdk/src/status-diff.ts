// SPDX-License-Identifier: MIT
// Pure helpers for comparing two keeper status snapshots. A monitoring client
// uses these to report what changed between polls: new rounds, rounds that
// disappeared, and separate counters for reveal, settlement and dependency
// health changes. A round is only reported as added or missing when its exact
// ID is absent on one side; missing counts stay unknown instead of zero.
//
// This module is pure: it does not fetch, does not mutate its inputs, and
// returns plain values so a UI can render them directly. It mirrors the shapes
// exported by `packages/sdk/src/status.ts` (the keeper status API).

import type {
  KeeperHealthState,
  KeeperRoundStatusView,
  KeeperServiceHealth,
} from "./status.js";

/** A status snapshot: the object returned by `GET /status`. */
export interface StatusSnapshot {
  contractId: string;
  network: string;
  /** Epoch seconds the snapshot was taken. */
  nowSeconds: number;
  rounds: KeeperRoundStatusView[];
  health: KeeperServiceHealth;
}

/** Compare two statuses by exact round ID within one contract and network. */
export interface CompareStatusSnapshotsOptions {
  /**
   * Require both snapshots to describe the same contract and network. Defaults
   * to true, so a client can never read another chain's rounds as changes.
   */
  requireSameContractAndNetwork?: boolean;
}

/** Why a round is reported as missing from the newer snapshot. */
export type RoundMissingReason = "not_seen_in_latest";

/** A round that exists in one snapshot but not the other. */
export interface MissingRound {
  /** The round ID from the side that has it. Empty when IDs are unusable. */
  roundId: string;
  status: KeeperRoundStatusView["status"];
  /** Why it is missing. Never implies the round settled or won. */
  reason: RoundMissingReason;
  /** The last known settlement indicator, preserved instead of guessed. */
  settlement: KeeperRoundStatusView["settlement"];
}

/** A round present in both snapshots, with any differing field listed. */
export interface CommonRoundChange {
  roundId: string;
  /** Non-null only when the status differs. */
  statusChange: { before: KeeperRoundStatusView["status"]; after: KeeperRoundStatusView["status"] } | null;
  /** Non-null only when the reveal counter differs. Null counts stay null. */
  revealCountChange: { before: number | null; after: number | null } | null;
  /** Non-null only when the settlement indicator differs. */
  settlementChange: {
    before: KeeperRoundStatusView["settlement"];
    after: KeeperRoundStatusView["settlement"];
  } | null;
  /** Non-null only when a deadline differs. */
  deadlineChange:
    | {
        commitDeadline: { before: number | null; after: number | null };
        revealDeadline: { before: number | null; after: number | null };
      }
    | null;
}

/** Dependency health changes between two snapshots. */
export interface HealthDiff {
  /** Non-empty when rpc or drand state changed. */
  changes: { field: "rpc" | "drand"; before: KeeperHealthState; after: KeeperHealthState }[];
  /** True when the newer snapshot is degraded or down. */
  degraded: boolean;
}

/** Counts for one snapshot. Unknown values stay null instead of becoming zero. */
export interface SideCounts {
  /** Number of rounds the snapshot reports. */
  total: number;
  /** Rounds the diff reports as added; null when counts are unknown. */
  added: number | null;
  /** Rounds the diff reports as removed; null when counts are unknown. */
  removed: number | null;
  /** Rounds in both snapshots with a change; null when counts are unknown. */
  changed: number | null;
}

/** Typed summary of what changed between two snapshots. */
export interface StatusDiff {
  /** False when the snapshots cannot be compared (contract, network, or IDs). */
  comparable: boolean;
  /** Why the comparison was refused, when it is not comparable. */
  refusal: string | null;
  /** Rounds present in the older snapshot but not in the newer one. */
  addedRounds: MissingRound[];
  /** Rounds present in the newer snapshot but not in the older one. */
  removedRounds: MissingRound[];
  /** Rounds in both, with differing fields, in deterministic order. */
  changedRounds: CommonRoundChange[];
  /** True when the two snapshots differ only in order. */
  onlyReordered: boolean;
  /** Per-side totals. Never treats a missing round as settled. */
  counts: { before: SideCounts; after: SideCounts };
  health: HealthDiff;
}

const HEALTH_FIELDS = ["rpc", "drand"] as const satisfies readonly (keyof KeeperServiceHealth)[];

/**
 * Canonical order for round IDs: numeric when both parse as non-negative
 * integers, otherwise lexicographic. Keeps output stable across polls, and
 * keeps large IDs (beyond 2^53) correct because string length breaks ties.
 */
export function compareRoundIds(a: string, b: string): number {
  const numericA = /^\d+$/.test(a) ? Number(a) : Number.NaN;
  const numericB = /^\d+$/.test(b) ? Number(b) : Number.NaN;
  if (Number.isFinite(numericA) && Number.isFinite(numericB)) {
    if (numericA !== numericB) return numericA < numericB ? -1 : 1;
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    return 0;
  }
  if (a !== b) return a < b ? -1 : 1;
  return 0;
}

function roundMap(snapshot: StatusSnapshot): Map<string, KeeperRoundStatusView> {
  const map = new Map<string, KeeperRoundStatusView>();
  for (const round of snapshot.rounds) {
    if (!map.has(round.roundId)) map.set(round.roundId, round);
  }
  return map;
}

function healthChanges(
  before: KeeperServiceHealth,
  after: KeeperServiceHealth,
): HealthDiff["changes"] {
  const changes: HealthDiff["changes"] = [];
  for (const field of HEALTH_FIELDS) {
    if (before[field] !== after[field]) changes.push({ field, before: before[field], after: after[field] });
  }
  return changes;
}

function isDegraded(health: KeeperServiceHealth): boolean {
  return health.rpc === "down" || health.drand === "down" || health.rpc === "degraded" || health.drand === "degraded";
}

function missingRound(round: KeeperRoundStatusView): MissingRound {
  return {
    roundId: round.roundId,
    status: round.status,
    reason: "not_seen_in_latest",
    settlement: round.settlement,
  };
}

function unusableIds(snapshot: StatusSnapshot): boolean {
  return snapshot.rounds.length > 0 && snapshot.rounds.every((round) => round.roundId.trim() === "");
}

/**
 * Compare two keeper status snapshots and report the difference.
 *
 * - Rounds are matched by exact `roundId` string. A round is "added" when its
 *   ID appears only in the newer snapshot and "removed" when it appears only
 *   in the older one. A round is never inferred as settled or won.
 * - Reveal counters, settlement and deadlines are reported separately from
 *   status changes.
 * - Missing counts (`null`) stay `null`; a missing count is never read as zero.
 * - Output order is deterministic: IDs sorted by numeric-then-lexicographic
 *   order, health changes in the order rpc, drand.
 * - Neither input is mutated and the result contains only plain values.
 */
export function diffKeeperStatusSnapshots(
  before: StatusSnapshot,
  after: StatusSnapshot,
  options: CompareStatusSnapshotsOptions = {},
): StatusDiff {
  const requireSame = options.requireSameContractAndNetwork ?? true;
  const contractSame = before.contractId === after.contractId;
  const networkSame = before.network === after.network;
  const refusal =
    requireSame && (!contractSame || !networkSame)
      ? `contract/network changed: ${before.contractId}/${before.network} -> ${after.contractId}/${after.network}`
      : null;

  const beforeById = new Map(before.rounds.map((round) => [round.roundId, round] as const));
  const afterById = new Map(after.rounds.map((round) => [round.roundId, round] as const));

  if (refusal === null && (unusableIds(before) || unusableIds(after))) {
    return {
      comparable: false,
      refusal: "round IDs are not usable",
      addedRounds: [],
      removedRounds: [],
      changedRounds: [],
      onlyReordered: false,
      counts: {
        before: { total: before.rounds.length, added: 0, removed: 0, changed: 0 },
        after: { total: after.rounds.length, added: 0, removed: 0, changed: 0 },
      },
      health: { changes: [], degraded: isDegraded(before.health) || isDegraded(after.health) },
    };
  }

  // A refused comparison (different contract or network) reports no round
  // changes, because rounds from another chain are not comparable.
  const comparable = refusal === null;
  const addedRounds: MissingRound[] = [];
  const removedRounds: MissingRound[] = [];
  const changedRounds: CommonRoundChange[] = [];

  if (comparable) {
    const beforeSorted = [...beforeById.keys()].sort(compareRoundIds);
    const afterSorted = [...afterById.keys()].sort(compareRoundIds);
    for (const id of beforeSorted) {
      if (!afterById.has(id)) removedRounds.push(missingRound(beforeById.get(id)!));
    }
    for (const id of afterSorted) {
      if (!beforeById.has(id)) addedRounds.push(missingRound(afterById.get(id)!));
    }

    for (const id of afterSorted) {
      const beforeRound = beforeById.get(id);
      const afterRound = afterById.get(id);
      if (!beforeRound || !afterRound) continue;

      const statusChange =
        beforeRound.status !== afterRound.status
          ? { before: beforeRound.status, after: afterRound.status }
          : null;
      const revealCountChange =
        beforeRound.revealedCount !== afterRound.revealedCount
          ? { before: beforeRound.revealedCount, after: afterRound.revealedCount }
          : null;
      const settlementChange =
        beforeRound.settlement !== afterRound.settlement
          ? { before: beforeRound.settlement, after: afterRound.settlement }
          : null;
      const deadlineChange =
        beforeRound.commitDeadline !== afterRound.commitDeadline ||
        beforeRound.revealDeadline !== afterRound.revealDeadline
          ? {
              commitDeadline: { before: beforeRound.commitDeadline, after: afterRound.commitDeadline },
              revealDeadline: { before: beforeRound.revealDeadline, after: afterRound.revealDeadline },
            }
          : null;

      if (statusChange || revealCountChange || settlementChange || deadlineChange) {
        changedRounds.push({ roundId: id, statusChange, revealCountChange, settlementChange, deadlineChange });
      }
    }
  }

  const healthDiff = comparable ? healthChanges(before.health, after.health) : [];
  const onlyReordered =
    comparable &&
    addedRounds.length === 0 &&
    removedRounds.length === 0 &&
    changedRounds.length === 0 &&
    healthDiff.length === 0;

  const changedCount = changedRounds.length;
  // When the comparison is refused, the split between added, removed and
  // changed is unknown. Null keeps that unknown instead of reporting zero.
  const added: number | null = comparable ? addedRounds.length : null;
  const removed: number | null = comparable ? removedRounds.length : null;
  const changed: number | null = comparable ? changedCount : null;
  return {
    comparable,
    refusal,
    addedRounds,
    removedRounds,
    changedRounds,
    onlyReordered,
    counts: {
      before: { total: before.rounds.length, added: comparable ? 0 : null, removed, changed },
      after: { total: after.rounds.length, added, removed: comparable ? 0 : null, changed },
    },
    health: {
      changes: healthDiff,
      degraded: comparable ? isDegraded(after.health) : isDegraded(before.health) || isDegraded(after.health),
    },
  };
}
