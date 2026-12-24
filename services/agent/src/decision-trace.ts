// Copyright (c) 2026 Sub Rosa contributors
// Public decision trace conversion.
//
// A recorded bidder run contains operational detail (private appraisal inputs,
// sealed artifacts, mandate material). This module maps only an explicit
// allowlist of fields into a versioned public trace. Unknown and private
// fields are dropped, never copied.

export const RECORDED_BIDDER_RUN_VERSION = "subrosa-bidder-run/v1";
export const PUBLIC_DECISION_TRACE_VERSION = "subrosa-public-decision-trace/v1";
export const PUBLIC_DECISION_EVENT_VERSION = 1;

export const BIDDER_STAGE_ORDER = [
  "mandate",
  "round",
  "appraisal",
  "seal",
  "commit",
] as const;

export type BidderStage = (typeof BIDDER_STAGE_ORDER)[number];

export type RecordedStageStatus =
  | "completed"
  | "skipped"
  | "started"
  | "pending"
  | "failed";

export type PublicEventStatus = "completed" | "skipped" | "incomplete" | "failed";

export type PublicDetailValue = string | number | boolean;

export interface RecordedBidderStage {
  stage: BidderStage;
  status: RecordedStageStatus;
  /** ISO-8601 timestamp for when the stage was observed. */
  at?: string;
  /** Operational detail. Only allowlisted keys survive conversion. */
  details?: Record<string, unknown>;
}

export interface RecordedBidderRun {
  version: typeof RECORDED_BIDDER_RUN_VERSION;
  runId: string;
  bidder: string;
  roundId: number;
  recordedAt: string;
  stages: RecordedBidderStage[];
}

export interface PublicDecisionEvent {
  version: typeof PUBLIC_DECISION_EVENT_VERSION;
  seq: number;
  stage: BidderStage;
  status: PublicEventStatus;
  label: string;
  at: string | null;
  details: Record<string, PublicDetailValue>;
  reason?: "not_reached";
}

export interface PublicDecisionTrace {
  version: typeof PUBLIC_DECISION_TRACE_VERSION;
  runId: string;
  bidder: string;
  roundId: number;
  recordedAt: string;
  events: PublicDecisionEvent[];
  counts: {
    completed: number;
    skipped: number;
    incomplete: number;
    failed: number;
  };
}

export class DecisionTraceError extends Error {
  readonly name = "DecisionTraceError";
}

const STAGE_LABELS: Record<BidderStage, string> = {
  mandate: "Verified session mandate",
  round: "Read authoritative round",
  appraisal: "Paid and validated appraisal",
  seal: "Sealed bid to Drand round",
  commit: "Committed sealed bid",
};

/** Explicit public-field allowlist. Nothing outside these keys is copied. */
const PUBLIC_STAGE_FIELDS: Record<BidderStage, readonly string[]> = {
  mandate: [
    "contractId",
    "principal",
    "expiresAt",
    "maxBidUsdc",
    "maxEscrowUsdc",
    "maxAppraisalSpendUsdc",
    "errorCode",
  ],
  round: ["roundId", "revealRound", "status", "errorCode"],
  appraisal: [
    "model",
    "fairValue",
    "suggestedMaxBid",
    "confidence",
    "inputsHash",
    "errorCode",
  ],
  seal: ["sealRound", "errorCode"],
  commit: ["txHash", "outcome", "errorCode"],
};

const TRACE_KEYS = new Set([
  "version",
  "runId",
  "bidder",
  "roundId",
  "recordedAt",
  "events",
  "counts",
]);
const EVENT_KEYS = new Set([
  "version",
  "seq",
  "stage",
  "status",
  "label",
  "at",
  "details",
  "reason",
]);
const COUNT_KEYS = new Set(["completed", "skipped", "incomplete", "failed"]);
const RECORDED_STATUSES = new Set<RecordedStageStatus>([
  "completed",
  "skipped",
  "started",
  "pending",
  "failed",
]);
const PUBLIC_STATUSES = new Set<PublicEventStatus>([
  "completed",
  "skipped",
  "incomplete",
  "failed",
]);

const STAGE_INDEX: ReadonlyMap<string, number> = new Map(
  BIDDER_STAGE_ORDER.map((stage, index) => [stage, index]),
);

const PRIVATE_KEY = /(secret|password|passwd|token|authorization|private|seed|mnemonic|attributes|ciphertext|blob|nonce|identity)/i;
const STELLAR_SECRET = /\bS[A-Z2-7]{55}\b/;
const ARMORED_CIPHERTEXT = /-----BEGIN AGE ENCRYPTED FILE-----/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string, max = 256): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DecisionTraceError(`${field} must be a non-empty string`);
  }
  if (value.length > max) {
    throw new DecisionTraceError(`${field} must be at most ${max} characters`);
  }
  return value;
}

function requireTimestamp(value: unknown, field: string): string {
  const text = requireString(value, field, 64);
  if (!Number.isFinite(Date.parse(text))) {
    throw new DecisionTraceError(`${field} must be an ISO-8601 timestamp`);
  }
  return text;
}

function assertNoSensitiveValue(value: string, field: string): void {
  if (STELLAR_SECRET.test(value) || ARMORED_CIPHERTEXT.test(value)) {
    throw new DecisionTraceError(`${field} contains a sensitive value`);
  }
}

function publicDetailValue(value: unknown): PublicDetailValue | undefined {
  if (typeof value === "string") {
    if (value.length > 128) return undefined;
    assertNoSensitiveValue(value, "public trace detail");
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "boolean") return value;
  return undefined;
}

function projectDetails(
  stage: BidderStage,
  details: unknown,
): Record<string, PublicDetailValue> {
  const out: Record<string, PublicDetailValue> = {};
  if (!isPlainObject(details)) return out;
  for (const key of PUBLIC_STAGE_FIELDS[stage]) {
    const value = publicDetailValue(details[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function mapStatus(status: RecordedStageStatus): PublicEventStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "skipped":
      return "skipped";
    case "started":
    case "pending":
      return "incomplete";
    case "failed":
      return "failed";
  }
}

/** Validate and normalize a recorded bidder run. Unknown fields are ignored. */
export function parseRecordedBidderRun(raw: unknown): RecordedBidderRun {
  if (!isPlainObject(raw)) {
    throw new DecisionTraceError("recorded bidder run must be a JSON object");
  }
  if (raw.version !== RECORDED_BIDDER_RUN_VERSION) {
    throw new DecisionTraceError(`unsupported recorded bidder run version: ${String(raw.version)}`);
  }
  const runId = requireString(raw.runId, "runId", 128);
  const bidder = requireString(raw.bidder, "bidder", 128);
  assertNoSensitiveValue(runId, "runId");
  assertNoSensitiveValue(bidder, "bidder");
  if (!Number.isSafeInteger(raw.roundId) || (raw.roundId as number) < 0) {
    throw new DecisionTraceError("roundId must be a non-negative safe integer");
  }
  const recordedAt = requireTimestamp(raw.recordedAt, "recordedAt");
  if (!Array.isArray(raw.stages)) {
    throw new DecisionTraceError("stages must be an array");
  }

  const stages: RecordedBidderStage[] = [];
  const seen = new Set<BidderStage>();
  let previousIndex = -1;
  let terminal = false;
  for (const entry of raw.stages) {
    if (!isPlainObject(entry)) {
      throw new DecisionTraceError("each recorded stage must be an object");
    }
    const stage = entry.stage;
    if (typeof stage !== "string" || !STAGE_INDEX.has(stage)) {
      throw new DecisionTraceError("recorded stage is not a supported bidder stage");
    }
    const typedStage = stage as BidderStage;
    const status = entry.status;
    if (typeof status !== "string" || !RECORDED_STATUSES.has(status as RecordedStageStatus)) {
      throw new DecisionTraceError(`stage ${typedStage} has an unsupported status`);
    }
    if (seen.has(typedStage)) {
      throw new DecisionTraceError(`repeated stage: ${typedStage}`);
    }
    if (terminal) {
      throw new DecisionTraceError(`stage ${typedStage} cannot follow a terminal stage`);
    }
    const index = STAGE_INDEX.get(typedStage)!;
    if (index !== previousIndex + 1) {
      throw new DecisionTraceError(
        "recorded stages must follow canonical order without gaps",
      );
    }
    const at = entry.at === undefined ? undefined : requireTimestamp(entry.at, `${typedStage}.at`);
    if (entry.details !== undefined && !isPlainObject(entry.details)) {
      throw new DecisionTraceError(`stage ${typedStage} details must be an object`);
    }
    const stageStatus = status as RecordedStageStatus;
    seen.add(typedStage);
    previousIndex = index;
    if (stageStatus === "started" || stageStatus === "pending" || stageStatus === "failed") {
      terminal = true;
    }
    stages.push({
      stage: typedStage,
      status: stageStatus,
      ...(at !== undefined ? { at } : {}),
      ...(entry.details !== undefined
        ? { details: entry.details as Record<string, unknown> }
        : {}),
    });
  }

  return {
    version: RECORDED_BIDDER_RUN_VERSION,
    runId,
    bidder,
    roundId: raw.roundId as number,
    recordedAt,
    stages,
  };
}

/**
 * Convert a recorded bidder run into a public, versioned decision trace.
 * Missing stages after the recorded prefix are marked `skipped` with
 * `reason: "not_reached"`; started/pending stages become `incomplete`.
 */
export function buildPublicDecisionTrace(raw: unknown): PublicDecisionTrace {
  const run = parseRecordedBidderRun(raw);
  const byStage = new Map(run.stages.map((stage) => [stage.stage, stage]));
  const events: PublicDecisionEvent[] = BIDDER_STAGE_ORDER.map((stage, seq) => {
    const recorded = byStage.get(stage);
    if (!recorded) {
      return {
        version: PUBLIC_DECISION_EVENT_VERSION,
        seq,
        stage,
        status: "skipped",
        label: STAGE_LABELS[stage],
        at: null,
        details: {},
        reason: "not_reached",
      };
    }
    return {
      version: PUBLIC_DECISION_EVENT_VERSION,
      seq,
      stage,
      status: mapStatus(recorded.status),
      label: STAGE_LABELS[stage],
      at: recorded.at ?? null,
      details: projectDetails(stage, recorded.details),
    };
  });

  const counts = { completed: 0, skipped: 0, incomplete: 0, failed: 0 };
  for (const event of events) counts[event.status] += 1;

  const trace: PublicDecisionTrace = {
    version: PUBLIC_DECISION_TRACE_VERSION,
    runId: run.runId,
    bidder: run.bidder,
    roundId: run.roundId,
    recordedAt: run.recordedAt,
    events,
    counts,
  };
  assertPublicDecisionTrace(trace);
  return trace;
}

function assertExactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new DecisionTraceError(`${label} contains an unexpected field`);
    }
  }
}

/** Reject any output that is malformed, out of order, or leaks private data. */
export function assertPublicDecisionTrace(raw: unknown): asserts raw is PublicDecisionTrace {
  if (!isPlainObject(raw)) {
    throw new DecisionTraceError("public decision trace must be an object");
  }
  assertExactKeys(raw, TRACE_KEYS, "public decision trace");
  assertNoPrivateFields(raw);
  if (raw.version !== PUBLIC_DECISION_TRACE_VERSION) {
    throw new DecisionTraceError("unsupported public decision trace version");
  }
  requireString(raw.runId, "runId", 128);
  requireString(raw.bidder, "bidder", 128);
  assertNoSensitiveValue(raw.runId as string, "runId");
  assertNoSensitiveValue(raw.bidder as string, "bidder");
  if (!Number.isSafeInteger(raw.roundId) || (raw.roundId as number) < 0) {
    throw new DecisionTraceError("roundId must be a non-negative safe integer");
  }
  requireTimestamp(raw.recordedAt, "recordedAt");
  if (!Array.isArray(raw.events)) {
    throw new DecisionTraceError("events must be an array");
  }
  if (raw.events.length !== BIDDER_STAGE_ORDER.length) {
    throw new DecisionTraceError("public decision trace must contain every bidder stage");
  }

  const counts = { completed: 0, skipped: 0, incomplete: 0, failed: 0 };
  raw.events.forEach((event, index) => {
    if (!isPlainObject(event)) {
      throw new DecisionTraceError("each public event must be an object");
    }
    assertExactKeys(event, EVENT_KEYS, "public event");
    const stage = BIDDER_STAGE_ORDER[index]!;
    if (event.version !== PUBLIC_DECISION_EVENT_VERSION) {
      throw new DecisionTraceError("unsupported public event version");
    }
    if (event.seq !== index) {
      throw new DecisionTraceError("public events must be ordered by seq");
    }
    if (event.stage !== stage) {
      throw new DecisionTraceError("public events must follow canonical stage order");
    }
    if (typeof event.status !== "string" || !PUBLIC_STATUSES.has(event.status as PublicEventStatus)) {
      throw new DecisionTraceError("public event has an unsupported status");
    }
    if (event.label !== STAGE_LABELS[stage]) {
      throw new DecisionTraceError("public event label does not match its stage");
    }
    if (event.at !== null) requireTimestamp(event.at, "event.at");
    if (event.reason !== undefined && event.reason !== "not_reached") {
      throw new DecisionTraceError("public event reason is not supported");
    }
    if (!isPlainObject(event.details)) {
      throw new DecisionTraceError("public event details must be an object");
    }
    const allowedDetails = new Set(PUBLIC_STAGE_FIELDS[stage]);
    for (const [key, value] of Object.entries(event.details)) {
      if (!allowedDetails.has(key)) {
        throw new DecisionTraceError(`public event ${stage} contains a non-public field`);
      }
      if (publicDetailValue(value) === undefined) {
        throw new DecisionTraceError(`public event ${stage} contains an unsupported value`);
      }
    }
    counts[event.status as PublicEventStatus] += 1;
  });

  if (!isPlainObject(raw.counts)) {
    throw new DecisionTraceError("counts must be an object");
  }
  assertExactKeys(raw.counts, COUNT_KEYS, "public decision trace counts");
  for (const key of COUNT_KEYS) {
    if (raw.counts[key] !== counts[key as keyof typeof counts]) {
      throw new DecisionTraceError("public decision trace counts do not match its events");
    }
  }
}

/** Convert and validate in one step. */
export function convertRecordedBidderRun(raw: unknown): PublicDecisionTrace {
  const trace = buildPublicDecisionTrace(raw);
  assertPublicDecisionTrace(trace);
  return trace;
}

/** Reject private keys anywhere in a JSON-like value (defense in depth). */
export function assertNoPrivateFields(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoPrivateFields(item, `${path}[${index}]`));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_KEY.test(key)) {
      throw new DecisionTraceError(`private field is not allowed in a public trace: ${path}.${key}`);
    }
    assertNoPrivateFields(child, `${path}.${key}`);
  }
}
