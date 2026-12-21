// Copyright (c) 2026 Sub Rosa contributors
/**
 * Dry-run repair planner for the persisted keeper queue (issue #741).
 *
 * `planQueueRepair` inspects the raw bytes of a saved queue file
 * (`.keeper-store.json`: `{ rounds, leases }`) and proposes an ordered list
 * of repair actions. It is pure and read-only: it never mutates its input,
 * never writes to disk, and never instantiates `KeeperStore` (whose loader
 * renames a corrupted file — exactly what a dry run must not do).
 *
 * Classification:
 *   - `valid`       — entry conforms to the store schema; proposed `keep`.
 *   - `duplicate`   — same work recorded more than once with identical
 *                     content; extras are proposed `drop-duplicate`.
 *   - `invalid`     — entry cannot be used as recorded (not an object, bad
 *                     round id, missing/ill-typed required fields, expired
 *                     lease); proposed `quarantine`.
 *   - `conflicting` — records disagree about the same round (differing
 *                     duplicates, key/id mismatch, overlapping leases held
 *                     by different owners, orphan leases, terminal status
 *                     still queued, …).
 *
 * Ambiguous records — anything `conflicting`, plus values this version
 * cannot interpret (unknown status/phase, literal duplicate JSON keys
 * whose earlier value was lost while parsing) — are always proposed
 * `manual-review` with `automatic: false`, and they also pull every other
 * record for the same round into manual review. Only unambiguous
 * `keep` / `drop-duplicate` / `quarantine` proposals are `automatic: true`.
 * Nothing here applies a proposal; an operator (or a future applier) does.
 *
 * Input is bounded: files over `maxBytes` are not parsed at all, and files
 * with more than `maxEntries` round+lease entries are not classified entry
 * by entry. Both cases yield a single file-level `manual-review` action.
 *
 * Ordering is deterministic and independent of the key order in the file:
 * file-level actions first, then by numeric round id, rounds before
 * leases, keep before drop/quarantine/manual-review, then target key.
 * Re-running on the same bytes yields the same
 * plan byte for byte.
 */
import { createHash } from "node:crypto";

import { normalizeRoundId } from "./store.js";

export const DEFAULT_REPAIR_MAX_BYTES = 1_048_576;
export const DEFAULT_REPAIR_MAX_ENTRIES = 10_000;

export interface QueueRepairOptions {
  /** Refuse to parse inputs larger than this. Default 1 MiB. */
  maxBytes?: number;
  /** Refuse to classify more than this many round+lease entries. Default 10k. */
  maxEntries?: number;
  /**
   * When given, leases expiring at or before this epoch-ms instant are
   * proposed `quarantine` as stale. When omitted, lease expiry is not
   * evaluated, keeping the plan a pure function of the file bytes.
   */
  nowMs?: number;
  /**
   * True size of the input when `input` holds only a bounded prefix of it
   * (the CLI reads at most `maxBytes + 1` bytes). Used for the bound check
   * and `input.bytes`; `input.sha256` is then `null` because the full
   * content was never read.
   */
  totalByteLength?: number;
}

export type QueueRepairActionKind =
  | "keep"
  | "drop-duplicate"
  | "quarantine"
  | "manual-review";

export type QueueRepairClassification =
  | "valid"
  | "duplicate"
  | "invalid"
  | "conflicting";

export interface QueueRepairTarget {
  kind: "file" | "round" | "lease";
  /** Map key as recorded in the file (`"[0]"`-style for array entries). */
  key: string;
  /** Normalized round id the record belongs to, when one can be determined. */
  roundId: string | null;
}

export interface QueueRepairAction {
  /** 1-based position in the deterministic plan order. */
  sequence: number;
  action: QueueRepairActionKind;
  /** True only when the proposal is unambiguous and safe to apply as-is. */
  automatic: boolean;
  classification: QueueRepairClassification;
  target: QueueRepairTarget;
  reasons: string[];
}

export interface QueueRepairPlan {
  version: 1;
  mode: "dry-run";
  readOnly: true;
  input: {
    bytes: number;
    /** SHA-256 of the examined bytes; `null` when only a prefix was read. */
    sha256: string | null;
    truncated: boolean;
    format: "store" | "empty" | "corrupt" | "invalid" | "oversized";
    entriesExamined: number;
    bounds: { maxBytes: number; maxEntries: number };
  };
  summary: {
    keep: number;
    dropDuplicate: number;
    quarantine: number;
    manualReview: number;
    automaticActions: number;
    needsManualReview: boolean;
    /** True when the plan proposes any change or manual review. */
    hasProposals: boolean;
  };
  actions: QueueRepairAction[];
  warnings: string[];
}

const KNOWN_STATUSES = new Set([
  "Unknown",
  "Open",
  "Revealing",
  "Cleared",
  "Settled",
  "Voided",
  "NotFound",
]);
const TERMINAL_STATUSES = new Set(["Settled", "Voided"]);
const KNOWN_PHASES = new Set([
  "awaiting-drand",
  "stale-open",
  "revealing",
  "awaiting-clear",
  "ready-to-clear",
  "ready-to-settle",
  "complete",
]);
const KNOWN_QUEUE_STATUSES = new Set(["queued", "in-flight", "terminal"]);
const ROUND_STRING_FIELDS = [
  "contractId",
  "network",
  "lastHash",
  "lastError",
  "lastAction",
] as const;

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with recursively sorted keys, for content-equality checks. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const parts = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function tryNormalizeRoundId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  try {
    return normalizeRoundId(value);
  } catch {
    return null;
  }
}

interface DuplicateKey {
  path: string[];
  key: string;
}

/**
 * Find literal duplicate object keys in (already JSON-validated) text.
 * `JSON.parse` silently keeps the last value, so a duplicated key means an
 * earlier record was lost and the surviving one cannot be trusted as the
 * only version — those records are ambiguous by construction.
 */
function findDuplicateKeys(text: string): DuplicateKey[] {
  const duplicates: DuplicateKey[] = [];
  let pos = 0;

  const skipWs = () => {
    while (pos < text.length && " \t\n\r".includes(text[pos]!)) pos++;
  };
  const parseString = (): string => {
    const start = pos;
    pos++; // opening quote
    while (pos < text.length) {
      if (text[pos] === "\\") pos += 2;
      else if (text[pos] === '"') {
        pos++;
        break;
      } else pos++;
    }
    return JSON.parse(text.slice(start, pos)) as string;
  };
  const parseValue = (path: string[]): void => {
    skipWs();
    const ch = text[pos];
    if (ch === "{") {
      pos++;
      const seen = new Set<string>();
      skipWs();
      if (text[pos] === "}") {
        pos++;
        return;
      }
      for (;;) {
        skipWs();
        const key = parseString();
        if (seen.has(key)) duplicates.push({ path, key });
        seen.add(key);
        skipWs();
        pos++; // ':'
        parseValue([...path, key]);
        skipWs();
        if (text[pos] === ",") {
          pos++;
          continue;
        }
        pos++; // '}'
        return;
      }
    }
    if (ch === "[") {
      pos++;
      skipWs();
      if (text[pos] === "]") {
        pos++;
        return;
      }
      for (let i = 0; ; i++) {
        parseValue([...path, `[${i}]`]);
        skipWs();
        if (text[pos] === ",") {
          pos++;
          continue;
        }
        pos++; // ']'
        return;
      }
    }
    if (ch === '"') {
      parseString();
      return;
    }
    while (pos < text.length && !" \t\n\r,}]".includes(text[pos]!)) pos++;
  };

  parseValue([]);
  return duplicates;
}

interface Assessment {
  kind: "round" | "lease";
  key: string;
  identity: string | null;
  /** Canonical content (roundId normalized) for duplicate comparison. */
  canonical: string;
  /** Raw record when it is a plain object, else null. */
  record: PlainObject | null;
  invalidReasons: string[];
  conflictReasons: string[];
  /** Reasons this version cannot safely interpret the record. */
  manualReasons: string[];
  notes: string[];
  action?: QueueRepairActionKind;
  classification?: QueueRepairClassification;
  extraReasons: string[];
}

function newAssessment(
  kind: Assessment["kind"],
  key: string,
  raw: unknown,
): Assessment {
  return {
    kind,
    key,
    identity: null,
    canonical: stableStringify(raw),
    record: isPlainObject(raw) ? raw : null,
    invalidReasons: [],
    conflictReasons: [],
    manualReasons: [],
    notes: [],
    extraReasons: [],
  };
}

function assessRound(
  key: string,
  raw: unknown,
  fromArray: boolean,
): Assessment {
  const a = newAssessment("round", key, raw);
  const keyId = fromArray ? null : tryNormalizeRoundId(key);
  if (!a.record) {
    a.identity = keyId;
    a.invalidReasons.push("entry is not an object");
    return a;
  }
  const record = a.record;

  const hasRoundId = "roundId" in record;
  const fieldId = hasRoundId ? tryNormalizeRoundId(record.roundId) : null;
  if (hasRoundId && fieldId === null) {
    a.invalidReasons.push(
      `roundId ${JSON.stringify(record.roundId)} is not a positive integer`,
    );
  }
  if (!hasRoundId && keyId === null) {
    a.invalidReasons.push("entry has no roundId and its key is not a round id");
  }
  if (fieldId !== null && !fromArray && keyId === null) {
    a.conflictReasons.push(
      `key ${JSON.stringify(key)} is not a round id but entry roundId is ${fieldId}`,
    );
  } else if (fieldId !== null && keyId !== null && fieldId !== keyId) {
    a.conflictReasons.push(
      `key ${JSON.stringify(key)} and entry roundId ${fieldId} name different rounds`,
    );
  }
  a.identity = fieldId ?? keyId;
  if (a.identity !== null && !fromArray && key !== a.identity && keyId === a.identity) {
    a.notes.push(
      `key ${JSON.stringify(key)} is a non-canonical spelling of round ${a.identity}`,
    );
  }
  if (a.identity !== null) {
    a.canonical = stableStringify({ ...record, roundId: a.identity });
  }

  const status = record.lastStatus;
  if (typeof status !== "string" || status === "") {
    a.invalidReasons.push("lastStatus is missing or not a string");
  } else if (!KNOWN_STATUSES.has(status)) {
    a.manualReasons.push(
      `lastStatus ${JSON.stringify(status)} is not a status this keeper version knows`,
    );
  }

  const retryCount = record.retryCount;
  if (
    typeof retryCount !== "number" ||
    !Number.isSafeInteger(retryCount) ||
    retryCount < 0
  ) {
    a.invalidReasons.push("retryCount is missing or not a non-negative integer");
  }

  for (const field of ROUND_STRING_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      a.invalidReasons.push(`${field} is not a string`);
    } else if ((field === "contractId" || field === "network") && value.trim() === "") {
      a.invalidReasons.push(`${field} is empty`);
    }
  }
  if (record.revealRound !== undefined) {
    if (tryNormalizeRoundId(record.revealRound) === null) {
      a.invalidReasons.push("revealRound is not a positive integer string");
    }
  }
  if (record.phase !== undefined) {
    if (typeof record.phase !== "string") {
      a.invalidReasons.push("phase is not a string");
    } else if (!KNOWN_PHASES.has(record.phase)) {
      a.manualReasons.push(
        `phase ${JSON.stringify(record.phase)} is not a phase this keeper version knows`,
      );
    }
  }
  if (record.cursor !== undefined) {
    const cursor = record.cursor;
    if (
      typeof cursor !== "string" &&
      !(typeof cursor === "number" && Number.isFinite(cursor))
    ) {
      a.invalidReasons.push("cursor is not a string or finite number");
    }
  }
  if (record.queueStatus !== undefined) {
    if (typeof record.queueStatus !== "string") {
      a.invalidReasons.push("queueStatus is not a string");
    } else if (!KNOWN_QUEUE_STATUSES.has(record.queueStatus)) {
      a.manualReasons.push(
        `queueStatus ${JSON.stringify(record.queueStatus)} is not a queue status this keeper version knows`,
      );
    } else if (typeof status === "string" && KNOWN_STATUSES.has(status)) {
      const terminal = TERMINAL_STATUSES.has(status);
      if (terminal && record.queueStatus !== "terminal") {
        a.conflictReasons.push(
          `lastStatus ${status} is terminal but queueStatus is ${record.queueStatus}`,
        );
      } else if (!terminal && record.queueStatus === "terminal") {
        a.conflictReasons.push(
          `queueStatus is terminal but lastStatus ${status} is not`,
        );
      }
    }
  }
  return a;
}

function assessLease(
  key: string,
  raw: unknown,
  fromArray: boolean,
): Assessment {
  const a = newAssessment("lease", key, raw);
  // Store lease keys are `contractId|network|roundId` (`*` when unscoped).
  const keyParts = fromArray ? [] : key.split("|");
  const keyId =
    keyParts.length === 3 ? tryNormalizeRoundId(keyParts[2]) : null;
  if (!a.record) {
    a.identity = keyId;
    a.invalidReasons.push("lease entry is not an object");
    return a;
  }
  const record = a.record;

  const hasRoundId = "roundId" in record;
  const fieldId = hasRoundId ? tryNormalizeRoundId(record.roundId) : null;
  if (hasRoundId && fieldId === null) {
    a.invalidReasons.push(
      `roundId ${JSON.stringify(record.roundId)} is not a positive integer`,
    );
  }
  if (!hasRoundId && keyId === null) {
    a.invalidReasons.push("lease has no roundId and its key names no round");
  }
  if (fieldId !== null && keyId !== null && fieldId !== keyId) {
    a.conflictReasons.push(
      `key ${JSON.stringify(key)} and lease roundId ${fieldId} name different rounds`,
    );
  }
  a.identity = fieldId ?? keyId;
  if (a.identity !== null) {
    a.canonical = stableStringify({ ...record, roundId: a.identity });
  }

  if (typeof record.owner !== "string" || record.owner.trim() === "") {
    a.invalidReasons.push("owner is missing or not a non-empty string");
  }
  const expiresAtMs = record.expiresAtMs;
  if (
    typeof expiresAtMs !== "number" ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs < 0
  ) {
    a.invalidReasons.push("expiresAtMs is missing or not a finite non-negative number");
  }
  for (const field of ["contractId", "network"] as const) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.trim() === "") {
      a.invalidReasons.push(`${field} is not a non-empty string`);
    }
  }
  return a;
}

function scopeOf(a: Assessment): { contractId?: string; network?: string } {
  const record = a.record ?? {};
  return {
    contractId:
      typeof record.contractId === "string" && record.contractId.trim() !== ""
        ? record.contractId
        : undefined,
    network:
      typeof record.network === "string" && record.network.trim() !== ""
        ? record.network
        : undefined,
  };
}

/** Mirrors the store: an unscoped lease overlaps every scope. */
function scopesOverlap(a: Assessment, b: Assessment): boolean {
  const sa = scopeOf(a);
  const sb = scopeOf(b);
  const contractOverlap =
    sa.contractId === undefined ||
    sb.contractId === undefined ||
    sa.contractId === sb.contractId;
  const networkOverlap =
    sa.network === undefined ||
    sb.network === undefined ||
    sa.network === sb.network;
  return contractOverlap && networkOverlap;
}

function isAmbiguous(a: Assessment): boolean {
  return a.conflictReasons.length > 0 || a.manualReasons.length > 0;
}

function classificationOf(a: Assessment): QueueRepairClassification {
  if (a.conflictReasons.length > 0) return "conflicting";
  if (a.invalidReasons.length > 0 || a.manualReasons.length > 0) return "invalid";
  return "valid";
}

/** Decide a record that stands alone (no same-round group ambiguity). */
function decideAlone(a: Assessment): void {
  a.classification = classificationOf(a);
  if (isAmbiguous(a)) {
    a.action = "manual-review";
  } else if (a.invalidReasons.length > 0) {
    a.action = "quarantine";
  } else {
    a.action = "keep";
    if (a.extraReasons.length === 0 && a.notes.length === 0) {
      a.extraReasons.push("record is valid");
    }
  }
}

function differingFields(group: Assessment[]): string[] {
  const fields = new Set<string>();
  for (const a of group) {
    if (a.record) for (const field of Object.keys(a.record)) fields.add(field);
  }
  const differing: string[] = [];
  for (const field of fields) {
    const values = new Set(
      group.map((a) =>
        stableStringify(
          field === "roundId" && a.identity !== null
            ? a.identity
            : a.record?.[field],
        ),
      ),
    );
    if (values.size > 1) differing.push(field);
  }
  return differing.sort();
}

/** Canonical keeper of an identical-duplicate group: exact key first. */
function keeperOf(group: Assessment[]): Assessment {
  const rank = (a: Assessment): [number, number, string] => {
    const scope = scopeOf(a);
    const canonicalKey =
      a.kind === "round"
        ? a.identity
        : `${scope.contractId ?? "*"}|${scope.network ?? "*"}|${a.identity}`;
    return [a.key === canonicalKey ? 0 : 1, a.key.length, a.key];
  };
  return [...group].sort((x, y) => {
    const rx = rank(x);
    const ry = rank(y);
    return rx[0] - ry[0] || rx[1] - ry[1] || (rx[2] < ry[2] ? -1 : rx[2] > ry[2] ? 1 : 0);
  })[0]!;
}

/**
 * Decide a group of records that all claim the same round (rounds) or
 * overlap on the same round (leases). Identical content collapses to one
 * keeper plus automatic duplicate drops; anything else is ambiguous and
 * the whole group goes to manual review.
 */
function decideGroup(group: Assessment[], noun: string): void {
  if (group.length === 1) {
    decideAlone(group[0]!);
    return;
  }
  const identical = group.every((a) => a.canonical === group[0]!.canonical);
  if (identical && !group.some(isAmbiguous)) {
    const keeper = keeperOf(group);
    for (const a of group) {
      if (a === keeper) {
        a.extraReasons.push(
          `${group.length} identical ${noun} records for round ${a.identity}; this is the canonical copy`,
        );
        decideAlone(a);
      } else {
        a.action = "drop-duplicate";
        a.classification = "duplicate";
        a.extraReasons.push(
          `identical duplicate of the ${noun} record kept under key ${JSON.stringify(keeper.key)}`,
        );
      }
    }
    return;
  }
  const fields = differingFields(group);
  for (const a of group) {
    a.action = "manual-review";
    a.classification = "conflicting";
    a.extraReasons.push(
      identical
        ? `${group.length} identical ${noun} records for round ${a.identity}, but at least one is ambiguous`
        : `${group.length} ${noun} records for round ${a.identity} disagree` +
            (fields.length > 0 ? ` on: ${fields.join(", ")}` : ""),
    );
  }
}

function toAction(a: Assessment): Omit<QueueRepairAction, "sequence"> {
  const reasons = [
    ...a.conflictReasons,
    ...a.manualReasons,
    ...a.invalidReasons,
    ...a.extraReasons,
    ...a.notes,
  ];
  return {
    action: a.action!,
    automatic: a.action !== "manual-review",
    classification: a.classification!,
    target: { kind: a.kind, key: a.key, roundId: a.identity },
    reasons: [...new Set(reasons)],
  };
}

const ACTION_RANK: Record<QueueRepairActionKind, number> = {
  keep: 0,
  "drop-duplicate": 1,
  quarantine: 2,
  "manual-review": 3,
};

function compareActions(
  x: Omit<QueueRepairAction, "sequence">,
  y: Omit<QueueRepairAction, "sequence">,
): number {
  const kindRank = (t: QueueRepairTarget) =>
    t.kind === "file" ? 0 : t.kind === "round" ? 1 : 2;
  if (x.target.kind === "file" || y.target.kind === "file") {
    const byKind = kindRank(x.target) - kindRank(y.target);
    if (byKind !== 0) return byKind;
  }
  const xid = x.target.roundId === null ? null : BigInt(x.target.roundId);
  const yid = y.target.roundId === null ? null : BigInt(y.target.roundId);
  if (xid !== null && yid !== null && xid !== yid) return xid < yid ? -1 : 1;
  if ((xid === null) !== (yid === null)) return xid === null ? 1 : -1;
  const byKind = kindRank(x.target) - kindRank(y.target);
  if (byKind !== 0) return byKind;
  const byAction = ACTION_RANK[x.action] - ACTION_RANK[y.action];
  if (byAction !== 0) return byAction;
  if (x.target.key !== y.target.key) return x.target.key < y.target.key ? -1 : 1;
  return 0;
}

function buildPlan(
  input: QueueRepairPlan["input"],
  rawActions: Omit<QueueRepairAction, "sequence">[],
  warnings: string[],
): QueueRepairPlan {
  const actions = [...rawActions]
    .sort(compareActions)
    .map((action, i) => ({ sequence: i + 1, ...action }));
  const count = (kind: QueueRepairActionKind) =>
    actions.filter((a) => a.action === kind).length;
  const summary = {
    keep: count("keep"),
    dropDuplicate: count("drop-duplicate"),
    quarantine: count("quarantine"),
    manualReview: count("manual-review"),
    automaticActions: actions.filter((a) => a.automatic).length,
    needsManualReview: count("manual-review") > 0,
    hasProposals:
      count("drop-duplicate") + count("quarantine") + count("manual-review") > 0,
  };
  return {
    version: 1,
    mode: "dry-run",
    readOnly: true,
    input,
    summary,
    actions,
    warnings: [...new Set(warnings)].sort(),
  };
}

function fileAction(reason: string): Omit<QueueRepairAction, "sequence"> {
  return {
    action: "manual-review",
    automatic: false,
    classification: "invalid",
    target: { kind: "file", key: "", roundId: null },
    reasons: [reason],
  };
}

function entriesOf(
  container: unknown,
): { entries: [string, unknown][]; fromArray: boolean } | null {
  if (Array.isArray(container)) {
    return {
      entries: container.map((value, i) => [`[${i}]`, value] as [string, unknown]),
      fromArray: true,
    };
  }
  if (isPlainObject(container)) {
    return { entries: Object.entries(container), fromArray: false };
  }
  return null;
}

/**
 * Plan a repair of the saved queue in `input` without changing anything.
 * Corrupt, oversized, or unrecognized input yields a manual-review plan
 * rather than throwing; only invalid planner options throw.
 */
export function planQueueRepair(
  input: Uint8Array | string,
  options: QueueRepairOptions = {},
): QueueRepairPlan {
  const maxBytes = options.maxBytes ?? DEFAULT_REPAIR_MAX_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_REPAIR_MAX_ENTRIES;
  for (const [name, value] of [
    ["maxBytes", maxBytes],
    ["maxEntries", maxEntries],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive integer, got ${value}`);
    }
  }
  if (
    options.nowMs !== undefined &&
    (!Number.isFinite(options.nowMs) || options.nowMs < 0)
  ) {
    throw new RangeError(`nowMs must be a finite non-negative number, got ${options.nowMs}`);
  }

  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const totalBytes = Math.max(bytes.length, options.totalByteLength ?? 0);
  const truncated = totalBytes > bytes.length;
  const baseInput = {
    bytes: totalBytes,
    sha256: truncated
      ? null
      : createHash("sha256").update(bytes).digest("hex"),
    truncated,
    bounds: { maxBytes, maxEntries },
  };

  if (totalBytes > maxBytes) {
    return buildPlan(
      { ...baseInput, format: "oversized", entriesExamined: 0 },
      [
        fileAction(
          `input is ${totalBytes} bytes, over the ${maxBytes}-byte bound; it was not parsed`,
        ),
      ],
      [],
    );
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return buildPlan(
      { ...baseInput, format: "corrupt", entriesExamined: 0 },
      [fileAction("input is not valid UTF-8; no entries could be classified")],
      [],
    );
  }
  if (text.trim() === "") {
    return buildPlan(
      { ...baseInput, format: "empty", entriesExamined: 0 },
      [],
      ["input is empty; the store treats this as an empty queue"],
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return buildPlan(
      { ...baseInput, format: "corrupt", entriesExamined: 0 },
      [
        fileAction(
          `input is not valid JSON (${error instanceof Error ? error.message : String(error)}); no entries could be classified`,
        ),
      ],
      [],
    );
  }
  if (!isPlainObject(parsed)) {
    return buildPlan(
      { ...baseInput, format: "invalid", entriesExamined: 0 },
      [fileAction("top level is not an object with rounds/leases")],
      [],
    );
  }

  const warnings: string[] = [];
  const duplicateKeys = findDuplicateKeys(text);
  const topDuplicates = duplicateKeys.filter((d) => d.path.length === 0);
  if (topDuplicates.length > 0) {
    return buildPlan(
      { ...baseInput, format: "invalid", entriesExamined: 0 },
      [
        fileAction(
          `duplicate top-level key(s) ${topDuplicates.map((d) => JSON.stringify(d.key)).join(", ")}: earlier values were lost while parsing, so the file is ambiguous`,
        ),
      ],
      warnings,
    );
  }
  for (const key of Object.keys(parsed)) {
    if (key !== "rounds" && key !== "leases") {
      warnings.push(`unknown top-level key ${JSON.stringify(key)} is ignored by the store`);
    }
  }

  if (!("rounds" in parsed)) {
    if (Object.keys(parsed).length === 0) {
      return buildPlan(
        { ...baseInput, format: "store", entriesExamined: 0 },
        [],
        warnings,
      );
    }
    return buildPlan(
      { ...baseInput, format: "invalid", entriesExamined: 0 },
      [fileAction("object has no rounds entry; this is not a saved queue")],
      warnings,
    );
  }
  const roundsContainer = entriesOf(parsed.rounds);
  if (roundsContainer === null) {
    return buildPlan(
      { ...baseInput, format: "invalid", entriesExamined: 0 },
      [fileAction("rounds is neither an object map nor an array")],
      warnings,
    );
  }
  if (roundsContainer.fromArray) {
    warnings.push("rounds is an array; the store writes an object map keyed by round id");
  }

  let leasesContainer: ReturnType<typeof entriesOf> = { entries: [], fromArray: false };
  let leasesContainerInvalid = false;
  if ("leases" in parsed && parsed.leases !== undefined) {
    leasesContainer = entriesOf(parsed.leases);
    if (leasesContainer === null) {
      leasesContainerInvalid = true;
      leasesContainer = { entries: [], fromArray: false };
    } else if (leasesContainer.fromArray) {
      warnings.push("leases is an array; the store writes an object map keyed by scope and round id");
    }
  }

  const entriesExamined =
    roundsContainer.entries.length + leasesContainer.entries.length;
  if (entriesExamined > maxEntries) {
    return buildPlan(
      { ...baseInput, format: "store", entriesExamined },
      [
        fileAction(
          `input has ${entriesExamined} entries, over the ${maxEntries}-entry bound; entries were not classified`,
        ),
      ],
      warnings,
    );
  }

  // Literal duplicate keys: mark the affected records ambiguous.
  const duplicateRecordKeys = new Map<string, string[]>();
  for (const dup of duplicateKeys) {
    if (dup.path.length === 1 && (dup.path[0] === "rounds" || dup.path[0] === "leases")) {
      const id = `${dup.path[0]}:${dup.key}`;
      duplicateRecordKeys.set(id, [
        ...(duplicateRecordKeys.get(id) ?? []),
        `key ${JSON.stringify(dup.key)} appears more than once in ${dup.path[0]}; the earlier record was lost while parsing`,
      ]);
    } else if (
      dup.path.length >= 2 &&
      (dup.path[0] === "rounds" || dup.path[0] === "leases")
    ) {
      const id = `${dup.path[0]}:${dup.path[1]}`;
      duplicateRecordKeys.set(id, [
        ...(duplicateRecordKeys.get(id) ?? []),
        `field ${JSON.stringify(dup.key)} appears more than once in this record; the earlier value was lost while parsing`,
      ]);
    }
  }
  const markDuplicates = (a: Assessment, container: string) => {
    const reasons = duplicateRecordKeys.get(`${container}:${a.key}`);
    if (reasons) a.manualReasons.push(...reasons);
  };

  const rounds = roundsContainer.entries.map(([key, raw]) => {
    const a = assessRound(key, raw, roundsContainer.fromArray);
    markDuplicates(a, "rounds");
    return a;
  });

  const roundGroups = new Map<string, Assessment[]>();
  for (const a of rounds) {
    if (a.identity === null) {
      decideAlone(a);
    } else {
      roundGroups.set(a.identity, [...(roundGroups.get(a.identity) ?? []), a]);
    }
  }
  for (const group of roundGroups.values()) decideGroup(group, "round");

  const keptRoundIds = new Set(
    rounds.filter((a) => a.action === "keep").map((a) => a.identity),
  );
  const knownRoundIds = new Set(
    rounds.map((a) => a.identity).filter((id) => id !== null),
  );

  const leases = leasesContainer.entries.map(([key, raw]) => {
    const a = assessLease(key, raw, leasesContainer.fromArray);
    markDuplicates(a, "leases");
    return a;
  });

  // Expired leases (only when a clock reading was supplied) are stale work
  // that cannot be holding the round, so they never create ambiguity.
  const liveLeases: Assessment[] = [];
  for (const a of leases) {
    const expiresAtMs = a.record?.expiresAtMs;
    const expired =
      options.nowMs !== undefined &&
      typeof expiresAtMs === "number" &&
      Number.isFinite(expiresAtMs) &&
      expiresAtMs <= options.nowMs &&
      a.manualReasons.length === 0;
    if (expired) {
      a.action = "quarantine";
      a.classification = "invalid";
      a.extraReasons.push(
        `lease expired at ${expiresAtMs} (now ${options.nowMs}); it no longer holds the round`,
      );
    } else {
      liveLeases.push(a);
    }
  }

  for (const a of liveLeases) {
    if (a.identity === null) continue;
    if (!knownRoundIds.has(a.identity)) {
      a.conflictReasons.push(
        `lease references round ${a.identity}, which has no queue record`,
      );
    } else if (!keptRoundIds.has(a.identity)) {
      a.conflictReasons.push(
        `lease references round ${a.identity}, whose queue record is not proposed keep`,
      );
    }
  }

  // Overlap components among live leases for the same round: overlapping
  // scopes cannot be told apart, so they are decided as one group.
  const leasesByRound = new Map<string, Assessment[]>();
  for (const a of liveLeases) {
    if (a.identity === null) {
      decideAlone(a);
    } else {
      leasesByRound.set(a.identity, [...(leasesByRound.get(a.identity) ?? []), a]);
    }
  }
  for (const group of leasesByRound.values()) {
    const parent = group.map((_, i) => i);
    const find = (i: number): number =>
      parent[i] === i ? i : (parent[i] = find(parent[i]!));
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (scopesOverlap(group[i]!, group[j]!)) {
          parent[find(i)] = find(j);
        }
      }
    }
    const components = new Map<number, Assessment[]>();
    group.forEach((a, i) => {
      const root = find(i);
      components.set(root, [...(components.get(root) ?? []), a]);
    });
    for (const component of components.values()) {
      if (component.length > 1) {
        const owners = new Set(
          component.map((a) =>
            typeof a.record?.owner === "string" ? a.record.owner : null,
          ),
        );
        if (owners.size > 1) {
          for (const a of component) {
            a.extraReasons.push(
              "overlapping leases for this round are held by different owners; duplicate work cannot be told apart",
            );
          }
        }
      }
      decideGroup(component, "lease");
    }
  }

  const rawActions = [...rounds, ...leases].map(toAction);
  if (leasesContainerInvalid) {
    rawActions.push({
      action: "manual-review",
      automatic: false,
      classification: "invalid",
      target: { kind: "lease", key: "leases", roundId: null },
      reasons: ["leases is neither an object map nor an array; its contents were not classified"],
    });
  }

  return buildPlan(
    { ...baseInput, format: "store", entriesExamined },
    rawActions,
    warnings,
  );
}
