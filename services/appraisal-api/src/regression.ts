// Copyright (c) 2026 Sub Rosa contributors
// Offline fixture-regression comparison for the appraisal model.
//
// Given a bounded set of appraisal requests and a previously recorded baseline
// revision of model outputs, this module re-appraises every request offline
// (pure `appraise()` — no network, no payment, no x402 endpoints) and classifies
// each record: exact match, output-only change, input-changed, duplicate, or
// missing in either direction. It emits a deterministic, machine-readable JSON
// summary with a clear exit code for CI regression checks.

import {
  appraise,
  inputsHash,
  parseAppraisalRequest,
  type Appraisal,
  type AppraisalRequest,
} from "./appraisal.js";

export const REGRESSION_SCHEMA = "sub-rosa-appraisal-regression/v1";
export const REGRESSION_MODEL = "subrosa-appraisal/v1";

/** Default cap on the number of request records in one regression run. */
export const DEFAULT_MAX_RECORDS = 1000;

/** Default tolerance: relative difference up to 1% is treated as a match. */
export const DEFAULT_FAIR_VALUE_THRESHOLD = 0.01;
export const DEFAULT_SUGGESTED_MAX_BID_THRESHOLD = 0.01;

export type RegressionClassification =
  | "exact-match"
  | "output-only-change"
  | "input-changed"
  | "missing-from-baseline"
  | "missing-from-requests"
  | "duplicate";

const CLASSIFICATION_ORDER: Record<RegressionClassification, number> = {
  "exact-match": 0,
  "output-only-change": 1,
  "input-changed": 2,
  "missing-from-baseline": 3,
  "missing-from-requests": 4,
  duplicate: 5,
};

export interface RegressionOptions {
  /** Max number of request records allowed. Default 1000. Oversized sets fail with RegressionError. */
  maxRecords?: number;
  /** Max relative difference for fairValue treated as a match. Default 0.01 (1%). Must be a finite number >= 0. */
  fairValueThreshold?: number;
  /** Max relative difference for suggestedMaxBid treated as a match. Default 0.01 (1%). Must be a finite number >= 0. */
  suggestedMaxBidThreshold?: number;
}

export interface BaselineAppraisalOutput {
  /** Item reference recorded in the baseline fixture revision. */
  itemRef: string;
  /** Canonical inputsHash of the request that produced the recorded output. */
  inputsHash: string;
  /** Recorded fairValue. */
  fairValue: number;
  /** Recorded suggestedMaxBid. */
  suggestedMaxBid: number;
}

export interface RegressionInput {
  /** Bounded request set to re-appraise offline. */
  requests: AppraisalRequest[];
  /** Previously recorded model outputs (baseline fixture revision). */
  baseline: BaselineAppraisalOutput[];
}

export interface NumericDiff {
  baseline: number;
  current: number;
  /** Absolute difference (current - baseline). */
  diff: number;
  /** Relative difference |current - baseline| / max(|current|, |baseline|). */
  relative: number;
  /** True when relative <= configured threshold. */
  withinThreshold: boolean;
}

export interface ItemDiff {
  itemRef: string;
  inputsHash: string;
  classification: RegressionClassification;
  /** Where this record originates: "requests" or "baseline". */
  source: "requests" | "baseline";
  /** Current offline appraisal (absent for missing-from-requests). */
  current?: Appraisal;
  /** Recorded baseline output (absent for missing-from-baseline). */
  baseline?: BaselineAppraisalOutput;
  /** True when the request's canonical inputs differ from the baseline's. */
  inputsChanged?: boolean;
  fairValue?: NumericDiff;
  suggestedMaxBid?: NumericDiff;
  /** True when current and baseline outputs are bitwise equal. */
  outputsExactlyEqual?: boolean;
  /** True when any compared output exceeds its configured threshold. */
  thresholdExceeded?: boolean;
}

export interface DuplicateEntry {
  itemRef: string;
  inputsHash: string;
  source: "requests" | "baseline";
  /** The itemRef of the first-seen occurrence this duplicates. */
  firstSeen: string;
}

export interface MissingDiagnostics {
  /** Baseline itemRefs with no matching request. */
  inBaselineNotRequests: string[];
  /** Request itemRefs with no matching baseline record. */
  inRequestsNotBaseline: string[];
}

export interface RegressionCounts {
  totalRequests: number;
  baselineRecords: number;
  exactMatch: number;
  outputOnlyChange: number;
  inputChanged: number;
  missingFromBaseline: number;
  missingFromRequests: number;
  duplicates: number;
}

export interface RegressionResult {
  schema: typeof REGRESSION_SCHEMA;
  model: typeof REGRESSION_MODEL;
  thresholds: { fairValue: number; suggestedMaxBid: number };
  limits: { maxRecords: number; receivedRecords: number };
  counts: RegressionCounts;
  items: ItemDiff[];
  duplicates: DuplicateEntry[];
  missing: MissingDiagnostics;
  status: "pass" | "fail";
  exitCode: 0 | 1;
}

export class RegressionError extends Error {
  readonly name = "RegressionError";

  constructor(message: string) {
    super(message);
  }
}

function assertFiniteThreshold(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RegressionError(`${name} must be a finite number >= 0, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Relative difference; symmetric, bounded, deterministic. */
function relativeDifference(a: number, b: number): number {
  const denom = Math.max(Math.abs(a), Math.abs(b), 1e-9);
  return Math.abs(a - b) / denom;
}

function compareNumber(baseline: number, current: number, threshold: number): NumericDiff {
  const diff = current - baseline;
  const relative = relativeDifference(baseline, current);
  return {
    baseline,
    current,
    diff,
    relative,
    withinThreshold: relative <= threshold,
  };
}

/**
 * Run an offline regression comparison of a bounded request set against a
 * baseline fixture revision. Throws RegressionError on invalid options or an
 * oversized request set.
 */
export function runRegression(input: RegressionInput, options: RegressionOptions = {}): RegressionResult {
  const { requests, baseline } = input;
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
  const fairValueThreshold = assertFiniteThreshold(options.fairValueThreshold ?? DEFAULT_FAIR_VALUE_THRESHOLD, "fairValueThreshold");
  const suggestedMaxBidThreshold = assertFiniteThreshold(
    options.suggestedMaxBidThreshold ?? DEFAULT_SUGGESTED_MAX_BID_THRESHOLD,
    "suggestedMaxBidThreshold",
  );

  if (!Number.isInteger(maxRecords) || maxRecords < 1) {
    throw new RegressionError(`maxRecords must be a positive integer, got ${JSON.stringify(maxRecords)}`);
  }
  if (requests.length > maxRecords) {
    throw new RegressionError(
      `request set exceeds maxRecords bound: ${requests.length} records > maxRecords ${maxRecords}`,
    );
  }

  // Normalize every request through the shared request parser so canonical
  // input identity (inputsHash) is computed on the same normalized form the
  // API itself uses. Invalid requests fail fast with AppraisalInputError.
  const normalizedRequests: AppraisalRequest[] = [];
  for (const req of requests) {
    normalizedRequests.push(parseAppraisalRequest(req));
  }

  const items: ItemDiff[] = [];
  const duplicates: DuplicateEntry[] = [];

  // Baseline index: first occurrence per itemRef wins for matching.
  const baselineByItemRef = new Map<string, BaselineAppraisalOutput>();
  const seenBaselineItemRefs = new Set<string>();
  for (const entry of baseline) {
    if (seenBaselineItemRefs.has(entry.itemRef)) {
      duplicates.push({
        itemRef: entry.itemRef,
        inputsHash: entry.inputsHash,
        source: "baseline",
        firstSeen: entry.itemRef,
      });
      continue;
    }
    seenBaselineItemRefs.add(entry.itemRef);
    baselineByItemRef.set(entry.itemRef, entry);
  }

  // Request-side uniqueness tracking by item reference. inputsHash is a
  // deterministic function of the full request (including itemRef), so tracking
  // itemRef subsumes tracking canonical input identity; both are recorded per
  // item for diagnostics.
  const seenRequestItemRefs = new Set<string>();
  const matchedRequestItemRefs = new Set<string>();

  for (const req of normalizedRequests) {
    const itemRef = req.itemRef;
    const hash = inputsHash(req);

    if (seenRequestItemRefs.has(itemRef)) {
      // Deterministic handling without silent loss: report both occurrences,
      // never drop either one silently.
      duplicates.push({
        itemRef,
        inputsHash: hash,
        source: "requests",
        firstSeen: itemRef,
      });
      items.push({
        itemRef,
        inputsHash: hash,
        classification: "duplicate",
        source: "requests",
        current: appraise(req),
      });
      continue;
    }

    seenRequestItemRefs.add(itemRef);
    matchedRequestItemRefs.add(itemRef);

    const current = appraise(req);
    const recorded = baselineByItemRef.get(itemRef);

    if (!recorded) {
      items.push({
        itemRef,
        inputsHash: hash,
        classification: "missing-from-baseline",
        source: "requests",
        current,
      });
      continue;
    }

    if (recorded.inputsHash !== hash) {
      const fv = compareNumber(recorded.fairValue, current.fairValue, fairValueThreshold);
      const smb = compareNumber(recorded.suggestedMaxBid, current.suggestedMaxBid, suggestedMaxBidThreshold);
      items.push({
        itemRef,
        inputsHash: hash,
        classification: "input-changed",
        source: "requests",
        baseline: recorded,
        current,
        inputsChanged: true,
        fairValue: fv,
        suggestedMaxBid: smb,
        outputsExactlyEqual: recorded.fairValue === current.fairValue && recorded.suggestedMaxBid === current.suggestedMaxBid,
        thresholdExceeded: !fv.withinThreshold || !smb.withinThreshold,
      });
      continue;
    }

    const fv = compareNumber(recorded.fairValue, current.fairValue, fairValueThreshold);
    const smb = compareNumber(recorded.suggestedMaxBid, current.suggestedMaxBid, suggestedMaxBidThreshold);
    const thresholdExceeded = !fv.withinThreshold || !smb.withinThreshold;

    items.push({
      itemRef,
      inputsHash: hash,
      classification: thresholdExceeded ? "output-only-change" : "exact-match",
      source: "requests",
      baseline: recorded,
      current,
      inputsChanged: false,
      fairValue: fv,
      suggestedMaxBid: smb,
      outputsExactlyEqual: recorded.fairValue === current.fairValue && recorded.suggestedMaxBid === current.suggestedMaxBid,
      thresholdExceeded,
    });
  }

  // Baseline records with no matching request.
  for (const entry of baseline) {
    if (!matchedRequestItemRefs.has(entry.itemRef)) {
      items.push({
        itemRef: entry.itemRef,
        inputsHash: entry.inputsHash,
        classification: "missing-from-requests",
        source: "baseline",
        baseline: entry,
      });
    }
  }

  items.sort((a, b) => {
    const ca = CLASSIFICATION_ORDER[a.classification];
    const cb = CLASSIFICATION_ORDER[b.classification];
    if (ca !== cb) return ca - cb;
    if (a.itemRef !== b.itemRef) return a.itemRef < b.itemRef ? -1 : 1;
    return a.inputsHash < b.inputsHash ? -1 : 1;
  });
  duplicates.sort((a, b) => {
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    if (a.itemRef !== b.itemRef) return a.itemRef < b.itemRef ? -1 : 1;
    return a.inputsHash < b.inputsHash ? -1 : 1;
  });

  const missing: MissingDiagnostics = {
    inBaselineNotRequests: baseline
      .filter((e) => !matchedRequestItemRefs.has(e.itemRef))
      .map((e) => e.itemRef)
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .sort(),
    inRequestsNotBaseline: items
      .filter((i) => i.classification === "missing-from-baseline")
      .map((i) => i.itemRef)
      .sort(),
  };

  const counts: RegressionCounts = {
    totalRequests: requests.length,
    baselineRecords: baseline.length,
    exactMatch: items.filter((i) => i.classification === "exact-match").length,
    outputOnlyChange: items.filter((i) => i.classification === "output-only-change").length,
    inputChanged: items.filter((i) => i.classification === "input-changed").length,
    missingFromBaseline: items.filter((i) => i.classification === "missing-from-baseline").length,
    missingFromRequests: items.filter((i) => i.classification === "missing-from-requests").length,
    duplicates: duplicates.length,
  };

  const failing =
    counts.outputOnlyChange > 0 ||
    counts.inputChanged > 0 ||
    counts.missingFromBaseline > 0 ||
    counts.missingFromRequests > 0 ||
    counts.duplicates > 0;
  const status: "pass" | "fail" = failing ? "fail" : "pass";
  const exitCode: 0 | 1 = status === "pass" ? 0 : 1;

  return {
    schema: REGRESSION_SCHEMA,
    model: REGRESSION_MODEL,
    thresholds: { fairValue: fairValueThreshold, suggestedMaxBid: suggestedMaxBidThreshold },
    limits: { maxRecords, receivedRecords: requests.length },
    counts,
    items,
    duplicates,
    missing,
    status,
    exitCode,
  };
}

/** Deterministic JSON serialization: sorted object keys, stable array order. */
export function regressionToJson(result: RegressionResult): string {
  return JSON.stringify(
    result,
    (key: string, value: unknown) => {
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(value as Record<string, unknown>).sort()) {
          const v = (value as Record<string, unknown>)[k];
          if (v === undefined) continue;
          sorted[k] = v;
        }
        return sorted;
      }
      return value;
    },
    2,
  );
}
