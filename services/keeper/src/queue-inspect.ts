// SPDX-License-Identifier: MIT
// Offline inspection of queued keeper work by round.
//
// Reads a saved keeper store without constructing `KeeperStore`, so it never
// rewrites the file, creates directories, or backs up corrupt data. The query
// validates its round selection, orders records by round id while preserving
// source order for ties, groups matching work by step and queue state, and
// supports deterministic cursor pagination.
import { normalizeError } from "@sub-rosa/logging/errors";
import type { Logger } from "@sub-rosa/logging";
import { DRY_RUN_PHASE_STEP, type KeeperDryRunPhase } from "./dry-run.js";
import {
  compareRoundIds,
  normalizeRoundId,
  readStoreSnapshot,
  scopesOverlap,
  type RoundIdInput,
  type WatchedRound,
} from "./store.js";

export type KeeperQueueStep =
  | "open-reveal"
  | "reveal"
  | "clear"
  | "settle"
  | "void"
  | "idle"
  | "unknown";

export type KeeperQueueRoundState = "queued" | "in-flight" | "terminal";

export interface QueuedWorkRetryMetadata {
  count: number;
  lastError: string | null;
  lastAction: string | null;
}

export interface QueuedWorkLeaseMetadata {
  owner: string;
  expiresAtMs: number;
}

export interface QueuedWorkItem {
  roundId: string;
  contractId: string | null;
  network: string | null;
  /** Next keeper lifecycle step, derived from phase or on-chain status. */
  step: KeeperQueueStep;
  /** Queue state persisted in the store. */
  state: KeeperQueueRoundState;
  /** Last observed on-chain round status. */
  status: string;
  retry: QueuedWorkRetryMetadata;
  lease: QueuedWorkLeaseMetadata | null;
  sourceIndex: number;
}

export interface QueuedWorkGroup {
  step: KeeperQueueStep;
  state: KeeperQueueRoundState;
  count: number;
  items: QueuedWorkItem[];
}

export interface QueuedWorkSelection {
  rounds: "all" | string[];
}

export interface QueuedWorkPage {
  selection: QueuedWorkSelection;
  /** Total matching records in the store, before pagination. */
  total: number;
  /** Records on this page. */
  count: number;
  /** True when this page has no records. */
  empty: boolean;
  groups: QueuedWorkGroup[];
  nextCursor: string | null;
}

export interface InspectQueuedWorkOptions {
  storePath?: string;
  /** Round selection: one or more round ids, or "all". Default: "all". */
  rounds?: "all" | readonly RoundIdInput[];
  pageSize?: number;
  /** Continuation token returned by a previous inspection page. */
  cursor?: string;
  logger?: Logger;
}

export class KeeperQueueQueryError extends Error {
  readonly name = "KeeperQueueQueryError";

  constructor(message: string) {
    super(message);
  }
}

export const DEFAULT_INSPECT_PAGE_SIZE = 20;
export const MAX_INSPECT_PAGE_SIZE = 100;

type NormalizedSelection = "all" | string[];

interface CursorPayload {
  v: 1;
  selection: string;
  afterRoundId: string;
  afterSourceIndex: number;
}

const DEFAULT_STEP_BY_STATUS: Record<string, KeeperQueueStep> = {
  Unknown: "open-reveal",
  Open: "open-reveal",
  Revealing: "reveal",
  Cleared: "settle",
  Settled: "idle",
  Voided: "idle",
};

function normalizeSelection(
  rounds: "all" | readonly RoundIdInput[] | undefined,
): NormalizedSelection {
  if (rounds === undefined || rounds === "all") return "all";
  if (!Array.isArray(rounds)) {
    throw new KeeperQueueQueryError(
      'round selection must be "all" or a list of round ids',
    );
  }
  if (rounds.length === 0) {
    throw new KeeperQueueQueryError("round selection must not be empty");
  }
  const normalized: string[] = [];
  for (const value of rounds) {
    try {
      normalized.push(normalizeRoundId(value));
    } catch (e) {
      throw new KeeperQueueQueryError(
        `invalid round selection: ${normalizeError(e).message}`,
      );
    }
  }
  return [...new Set(normalized)].sort((a, b) => compareRoundIds(a, b));
}

function normalizePageSize(pageSize: number | undefined): number {
  const value = pageSize ?? DEFAULT_INSPECT_PAGE_SIZE;
  if (!Number.isInteger(value) || value < 1 || value > MAX_INSPECT_PAGE_SIZE) {
    throw new KeeperQueueQueryError(
      `pageSize must be an integer between 1 and ${MAX_INSPECT_PAGE_SIZE}, got ${value}`,
    );
  }
  return value;
}

function selectionKey(selection: NormalizedSelection): string {
  return selection === "all" ? "all" : selection.join(",");
}

function encodeCursor(
  selection: NormalizedSelection,
  item: QueuedWorkItem,
): string {
  const payload: CursorPayload = {
    v: 1,
    selection: selectionKey(selection),
    afterRoundId: item.roundId,
    afterSourceIndex: item.sourceIndex,
  };
  return Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
}

function decodeCursor(
  cursor: string,
  selection: NormalizedSelection,
): { roundId: string; sourceIndex: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf-8"));
  } catch {
    throw new KeeperQueueQueryError("invalid continuation cursor");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new KeeperQueueQueryError("invalid continuation cursor");
  }
  const payload = parsed as Partial<CursorPayload>;
  if (
    payload.v !== 1 ||
    typeof payload.selection !== "string" ||
    typeof payload.afterRoundId !== "string" ||
    typeof payload.afterSourceIndex !== "number" ||
    !Number.isInteger(payload.afterSourceIndex)
  ) {
    throw new KeeperQueueQueryError("invalid continuation cursor");
  }
  let afterRoundId: string;
  try {
    afterRoundId = normalizeRoundId(payload.afterRoundId);
  } catch {
    throw new KeeperQueueQueryError("invalid continuation cursor");
  }
  if (payload.selection !== selectionKey(selection)) {
    throw new KeeperQueueQueryError(
      "continuation cursor does not match the round selection",
    );
  }
  return { roundId: afterRoundId, sourceIndex: payload.afterSourceIndex };
}

function stepForRound(round: WatchedRound): KeeperQueueStep {
  const phase = round.phase;
  if (
    phase !== undefined &&
    Object.prototype.hasOwnProperty.call(DRY_RUN_PHASE_STEP, phase)
  ) {
    const step = DRY_RUN_PHASE_STEP[phase as KeeperDryRunPhase];
    return step ?? "idle";
  }
  return DEFAULT_STEP_BY_STATUS[round.lastStatus] ?? "unknown";
}

function stateForRound(round: WatchedRound): KeeperQueueRoundState {
  if (
    round.queueStatus === "queued" ||
    round.queueStatus === "in-flight" ||
    round.queueStatus === "terminal"
  ) {
    return round.queueStatus;
  }
  if (round.lastStatus === "Settled" || round.lastStatus === "Voided") {
    return "terminal";
  }
  return "queued";
}

function retryMetadataForRound(round: WatchedRound): QueuedWorkRetryMetadata {
  return {
    count:
      typeof round.retryCount === "number" && Number.isFinite(round.retryCount)
        ? round.retryCount
        : 0,
    lastError: typeof round.lastError === "string" ? round.lastError : null,
    lastAction: typeof round.lastAction === "string" ? round.lastAction : null,
  };
}

function groupItems(items: QueuedWorkItem[]): QueuedWorkGroup[] {
  const groups: QueuedWorkGroup[] = [];
  const byKey = new Map<string, QueuedWorkGroup>();
  for (const item of items) {
    const key = `${item.step}|${item.state}`;
    let group = byKey.get(key);
    if (!group) {
      group = { step: item.step, state: item.state, count: 0, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
    group.count += 1;
  }
  return groups;
}

function isAfterCursor(
  item: QueuedWorkItem,
  after: { roundId: string; sourceIndex: number },
): boolean {
  const cmp = compareRoundIds(item.roundId, after.roundId);
  if (cmp !== 0) return cmp > 0;
  return item.sourceIndex > after.sourceIndex;
}

/**
 * Inspect queued work in a saved store without writing to it.
 *
 * Selection accepts one or more round ids or "all"; malformed or empty
 * selections throw `KeeperQueueQueryError`. Records are ordered by round id
 * (numeric ascending), and records that tie on round id keep their source
 * order. Matching records are grouped by next step and queue state, with retry
 * metadata and lease details where the store has them. Pagination uses a
 * stable continuation token tied to the selection.
 */
export function inspectQueuedWork(
  options: InspectQueuedWorkOptions = {},
): QueuedWorkPage {
  const selection = normalizeSelection(options.rounds);
  const pageSize = normalizePageSize(options.pageSize);
  const after =
    options.cursor === undefined
      ? undefined
      : decodeCursor(options.cursor, selection);

  const snapshot = readStoreSnapshot(options.storePath, options.logger);
  const rounds = selection === "all" ? undefined : new Set(selection);

  const allItems: QueuedWorkItem[] = snapshot.rounds
    .filter(
      ({ round }) => rounds === undefined || rounds.has(round.roundId),
    )
    .map(({ round, sourceIndex }) => {
      const contractId =
        typeof round.contractId === "string" ? round.contractId : undefined;
      const network = typeof round.network === "string" ? round.network : undefined;
      // Deployments can share a store, so the round id alone does not identify
      // the lease: match its contract and network the way KeeperStore does.
      const lease = snapshot.leases.find(
        (candidate) =>
          candidate.roundId === round.roundId &&
          scopesOverlap(candidate, { contractId, network }),
      );
      return {
        roundId: round.roundId,
        contractId: contractId ?? null,
        network: network ?? null,
        step: stepForRound(round),
        state: stateForRound(round),
        status: typeof round.lastStatus === "string" ? round.lastStatus : "Unknown",
        retry: retryMetadataForRound(round),
        lease: lease
          ? { owner: lease.owner, expiresAtMs: lease.expiresAtMs }
          : null,
        sourceIndex,
      };
    })
    .sort(
      (a, b) =>
        compareRoundIds(a.roundId, b.roundId) || a.sourceIndex - b.sourceIndex,
    );

  const total = allItems.length;
  const remaining = after
    ? allItems.filter((item) => isAfterCursor(item, after))
    : allItems;
  const pageItems = remaining.slice(0, pageSize);
  const nextCursor =
    remaining.length > pageSize && pageItems.length > 0
      ? encodeCursor(selection, pageItems[pageItems.length - 1])
      : null;

  return {
    selection: { rounds: selection },
    total,
    count: pageItems.length,
    empty: pageItems.length === 0,
    groups: groupItems(pageItems),
    nextCursor,
  };
}

/** Render an inspection page as stable, pretty-printed JSON. */
export function formatQueuedWorkJson(page: QueuedWorkPage): string {
  return JSON.stringify(page, null, 2);
}

/** Render an inspection page as human-readable text. */
export function formatQueuedWorkText(page: QueuedWorkPage): string {
  const target =
    page.selection.rounds === "all"
      ? "all rounds"
      : `round ${page.selection.rounds.join(", ")}`;
  if (page.empty) {
    return `No queued work found for ${target} (${page.total} matching record(s)).\n`;
  }
  const lines: string[] = [];
  lines.push(
    `Queued work for ${target}: ${page.count} of ${page.total} record(s)`,
  );
  for (const group of page.groups) {
    lines.push(`[${group.step} / ${group.state}] ${group.count}`);
    for (const item of group.items) {
      const contract = item.contractId ? ` contract=${item.contractId}` : "";
      const network = item.network ? ` network=${JSON.stringify(item.network)}` : "";
      const retry =
        ` retries=${item.retry.count}` +
        (item.retry.lastError !== null
          ? ` lastError=${JSON.stringify(item.retry.lastError)}`
          : "");
      const lease = item.lease
        ? ` lease=${item.lease.owner}@${item.lease.expiresAtMs}`
        : "";
      lines.push(
        `- round ${item.roundId}${contract}${network} status=${item.status}${retry}${lease}`,
      );
    }
  }
  if (page.nextCursor !== null) {
    lines.push(`next cursor: ${page.nextCursor}`);
  }
  return `${lines.join("\n")}\n`;
}
