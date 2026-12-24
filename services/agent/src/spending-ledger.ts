// Copyright (c) 2026 Sub Rosa contributors
// Pure, offline per-round spending ledger over recorded appraisal outcomes.
// All accounting is performed strictly in bigint stroops using `usdcToStroops`.

import { MandateError, usdcToStroops } from "./mandate.js";

export type AppraisalOutcomeStatus = "confirmed" | "failed" | "unknown";

export type LedgerDiscrepancyCode =
  | "ALLOWANCE_EXCEEDED"
  | "CONFLICTING_TX_REF"
  | "DUPLICATE_SETTLEMENT"
  | "MISSING_ALLOWANCE"
  | "MISSING_TX_REF"
  | "SECRET_IDENTIFIER_REDACTED";

export interface AppraisalAllowanceInput {
  readonly roundId: string;
  readonly agentId: string;
  readonly maxAppraisalSpendStroops?: bigint | string;
  readonly maxAppraisalSpendUsdc?: number;
}

export interface AppraisalLedgerRecord {
  readonly roundId: string;
  readonly agentId: string;
  readonly status: AppraisalOutcomeStatus;
  readonly txRef?: string | null;
  readonly amountStroops?: bigint | string;
  readonly amountUsdc?: number;
  readonly maxAppraisalSpendStroops?: bigint | string;
  readonly maxAppraisalSpendUsdc?: number;
}

export interface LedgerBucket {
  readonly count: number;
  readonly totalAmountStroops: bigint;
  readonly txRefs: readonly string[];
}

export interface LedgerDiscrepancy {
  readonly code: LedgerDiscrepancyCode;
  readonly roundId: string;
  readonly agentId: string;
  readonly txRef: string | null;
  readonly detail: string;
}

export interface AgentRoundSpendingEntry {
  readonly roundId: string;
  readonly agentId: string;
  readonly allowanceStroops: bigint | null;
  readonly confirmedSpentStroops: bigint;
  /** `allowanceStroops - confirmedSpentStroops` (negative when over budget). */
  readonly remainingAllowanceStroops: bigint | null;
  /** Amount spent above allowance (`0n` when within allowance or unknown). */
  readonly overAllowanceStroops: bigint;
  readonly confirmedCount: number;
  readonly duplicateCount: number;
  readonly confirmedTxRefs: readonly string[];
  readonly failed: LedgerBucket;
  readonly unknown: LedgerBucket;
  readonly conflicting: LedgerBucket;
  readonly discrepancies: readonly LedgerDiscrepancy[];
}

export interface SpendingLedger {
  readonly totalRecords: number;
  readonly entryCount: number;
  readonly totalConfirmedSpentStroops: bigint;
  readonly hasDiscrepancies: boolean;
  readonly entries: readonly AgentRoundSpendingEntry[];
  readonly discrepancies: readonly LedgerDiscrepancy[];
}

export interface BuildSpendingLedgerOptions {
  readonly allowances?: readonly AppraisalAllowanceInput[];
}

const ROUND_ID_RE = /^[1-9]\d*$/;
const STROOPS_RE = /^(0|[1-9]\d*)$/;
const STELLAR_SECRET_RE = /\bS[A-Z2-7]{55}\b/g;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRoundIds(a: string, b: string): number {
  const ai = ROUND_ID_RE.test(a) ? BigInt(a) : null;
  const bi = ROUND_ID_RE.test(b) ? BigInt(b) : null;
  if (ai !== null && bi !== null) {
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  }
  return compareStrings(a, b);
}

function sanitizePublicIdentifier(
  raw: string,
  field: string,
): { value: string; redacted: boolean } {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new MandateError(`${field} must be a non-empty string`);
  }
  STELLAR_SECRET_RE.lastIndex = 0;
  const trimmed = raw.trim();
  if (STELLAR_SECRET_RE.test(trimmed)) {
    STELLAR_SECRET_RE.lastIndex = 0;
    return {
      value: trimmed.replace(STELLAR_SECRET_RE, "<redacted-secret>"),
      redacted: true,
    };
  }
  return { value: trimmed, redacted: false };
}

function parseExactStroops(
  stroopsValue: bigint | string | undefined,
  usdcValue: number | undefined,
  field: string,
): bigint {
  if (stroopsValue !== undefined) {
    if (typeof stroopsValue === "bigint") {
      if (stroopsValue < 0n) {
        throw new MandateError(`${field} must be non-negative`);
      }
      return stroopsValue;
    }
    if (typeof stroopsValue === "string" && STROOPS_RE.test(stroopsValue)) {
      return BigInt(stroopsValue);
    }
    throw new MandateError(`${field} must be a non-negative integer string or bigint`);
  }
  if (usdcValue !== undefined) {
    return usdcToStroops(usdcValue);
  }
  throw new MandateError(`${field} is required`);
}

function parseOptionalAllowance(
  stroopsValue: bigint | string | undefined,
  usdcValue: number | undefined,
): bigint | null {
  if (stroopsValue === undefined && usdcValue === undefined) {
    return null;
  }
  return parseExactStroops(stroopsValue, usdcValue, "maxAppraisalSpend");
}

function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0");
  const trimmed = frac.replace(/0+$/, "");
  const displayFrac = trimmed.length < 2 ? frac.slice(0, 2) : trimmed;
  return `${negative ? "-" : ""}${whole}.${displayFrac}`;
}

interface NormalizedRecord {
  readonly roundId: string;
  readonly agentId: string;
  readonly status: AppraisalOutcomeStatus;
  readonly txRef: string | null;
  readonly amountStroops: bigint;
  readonly inlineAllowanceStroops: bigint | null;
  readonly secretRedacted: boolean;
}

interface MutableEntry {
  roundId: string;
  agentId: string;
  allowanceStroops: bigint | null;
  confirmedSpentStroops: bigint;
  confirmedTxRefs: Set<string>;
  confirmedCount: number;
  duplicateCount: number;
  failed: { count: number; totalAmountStroops: bigint; txRefs: Set<string> };
  unknown: { count: number; totalAmountStroops: bigint; txRefs: Set<string> };
  conflicting: { count: number; totalAmountStroops: bigint; txRefs: Set<string> };
  discrepancies: LedgerDiscrepancy[];
}

function entryKey(roundId: string, agentId: string): string {
  return `${roundId}\u0000${agentId}`;
}

function getOrCreateEntry(
  entries: Map<string, MutableEntry>,
  roundId: string,
  agentId: string,
): MutableEntry {
  const key = entryKey(roundId, agentId);
  let existing = entries.get(key);
  if (!existing) {
    existing = {
      roundId,
      agentId,
      allowanceStroops: null,
      confirmedSpentStroops: 0n,
      confirmedTxRefs: new Set(),
      confirmedCount: 0,
      duplicateCount: 0,
      failed: { count: 0, totalAmountStroops: 0n, txRefs: new Set() },
      unknown: { count: 0, totalAmountStroops: 0n, txRefs: new Set() },
      conflicting: { count: 0, totalAmountStroops: 0n, txRefs: new Set() },
      discrepancies: [],
    };
    entries.set(key, existing);
  }
  return existing;
}

/**
 * Pure reducer that builds a per-round, per-agent appraisal spending ledger
 * from recorded or synthetic outcomes using exact `bigint` stroop arithmetic.
 */
export function buildSpendingLedger(
  records: readonly AppraisalLedgerRecord[],
  options: BuildSpendingLedgerOptions = {},
): SpendingLedger {
  const entries = new Map<string, MutableEntry>();

  if (options.allowances) {
    for (const item of options.allowances) {
      const roundId = item.roundId.trim();
      if (!roundId) throw new MandateError("allowance roundId must be non-empty");
      const agent = sanitizePublicIdentifier(item.agentId, "allowance agentId");
      const allowance = parseOptionalAllowance(
        item.maxAppraisalSpendStroops,
        item.maxAppraisalSpendUsdc,
      );
      const entry = getOrCreateEntry(entries, roundId, agent.value);
      if (allowance !== null) {
        entry.allowanceStroops = allowance;
      }
      if (agent.redacted) {
        entry.discrepancies.push({
          code: "SECRET_IDENTIFIER_REDACTED",
          roundId,
          agentId: agent.value,
          txRef: null,
          detail: "redacted secret-shaped identifier from allowance input",
        });
      }
    }
  }

  // Pass 1: normalize all records and detect conflicting txRefs order-independently.
  const normalized: NormalizedRecord[] = [];
  const txSignatures = new Map<string, Set<string>>();

  for (const record of records) {
    const roundId = record.roundId.trim();
    if (!roundId) throw new MandateError("record roundId must be non-empty");
    if (
      record.status !== "confirmed" &&
      record.status !== "failed" &&
      record.status !== "unknown"
    ) {
      throw new MandateError(`unsupported appraisal status: ${String(record.status)}`);
    }

    const agent = sanitizePublicIdentifier(record.agentId, "record agentId");
    let txRef: string | null = null;
    let txRedacted = false;
    if (record.txRef !== undefined && record.txRef !== null && record.txRef.trim() !== "") {
      const sanitizedTx = sanitizePublicIdentifier(record.txRef, "record txRef");
      txRef = sanitizedTx.value;
      txRedacted = sanitizedTx.redacted;
    }

    const amountStroops = parseExactStroops(
      record.amountStroops,
      record.amountUsdc,
      "amount",
    );
    const inlineAllowanceStroops = parseOptionalAllowance(
      record.maxAppraisalSpendStroops,
      record.maxAppraisalSpendUsdc,
    );

    const item: NormalizedRecord = {
      roundId,
      agentId: agent.value,
      status: record.status,
      txRef,
      amountStroops,
      inlineAllowanceStroops,
      secretRedacted: agent.redacted || txRedacted,
    };
    normalized.push(item);

    if (txRef !== null) {
      const sig = `${roundId}|${agent.value}|${amountStroops.toString()}|${record.status}`;
      const set = txSignatures.get(txRef) ?? new Set<string>();
      set.add(sig);
      txSignatures.set(txRef, set);
    }
  }

  const conflictingTxRefs = new Set<string>();
  for (const [txRef, sigs] of txSignatures.entries()) {
    if (sigs.size > 1) {
      conflictingTxRefs.add(txRef);
    }
  }

  // Pass 2: accumulate into confirmed (once per txRef), failed, unknown, and conflicting buckets.
  const seenConfirmedTxRefs = new Set<string>();

  for (const rec of normalized) {
    const entry = getOrCreateEntry(entries, rec.roundId, rec.agentId);
    if (entry.allowanceStroops === null && rec.inlineAllowanceStroops !== null) {
      entry.allowanceStroops = rec.inlineAllowanceStroops;
    }

    if (rec.secretRedacted) {
      entry.discrepancies.push({
        code: "SECRET_IDENTIFIER_REDACTED",
        roundId: rec.roundId,
        agentId: rec.agentId,
        txRef: rec.txRef,
        detail: "redacted secret-shaped identifier from appraisal record",
      });
    }

    if (rec.txRef !== null && conflictingTxRefs.has(rec.txRef)) {
      entry.conflicting.count += 1;
      entry.conflicting.totalAmountStroops += rec.amountStroops;
      entry.conflicting.txRefs.add(rec.txRef);
      entry.discrepancies.push({
        code: "CONFLICTING_TX_REF",
        roundId: rec.roundId,
        agentId: rec.agentId,
        txRef: rec.txRef,
        detail: `transaction reference ${rec.txRef} has conflicting recorded attributes or statuses`,
      });
      continue;
    }

    if (rec.status === "failed") {
      entry.failed.count += 1;
      entry.failed.totalAmountStroops += rec.amountStroops;
      if (rec.txRef !== null) entry.failed.txRefs.add(rec.txRef);
      continue;
    }

    if (rec.status === "unknown") {
      entry.unknown.count += 1;
      entry.unknown.totalAmountStroops += rec.amountStroops;
      if (rec.txRef !== null) entry.unknown.txRefs.add(rec.txRef);
      continue;
    }

    // Confirmed status without txRef cannot be deduplicated safely; keep in unknown bucket.
    if (rec.txRef === null) {
      entry.unknown.count += 1;
      entry.unknown.totalAmountStroops += rec.amountStroops;
      entry.discrepancies.push({
        code: "MISSING_TX_REF",
        roundId: rec.roundId,
        agentId: rec.agentId,
        txRef: null,
        detail: "confirmed appraisal record is missing txRef; kept in unknown bucket",
      });
      continue;
    }

    if (seenConfirmedTxRefs.has(rec.txRef)) {
      entry.duplicateCount += 1;
      entry.discrepancies.push({
        code: "DUPLICATE_SETTLEMENT",
        roundId: rec.roundId,
        agentId: rec.agentId,
        txRef: rec.txRef,
        detail: `duplicate confirmed settlement ignored for txRef ${rec.txRef}`,
      });
      continue;
    }

    seenConfirmedTxRefs.add(rec.txRef);
    entry.confirmedCount += 1;
    entry.confirmedSpentStroops += rec.amountStroops;
    entry.confirmedTxRefs.add(rec.txRef);
  }

  const finalEntries: AgentRoundSpendingEntry[] = [];
  const allDiscrepancies: LedgerDiscrepancy[] = [];
  let totalConfirmedSpentStroops = 0n;

  const sortedEntries = [...entries.values()].sort(
    (a, b) => compareRoundIds(a.roundId, b.roundId) || compareStrings(a.agentId, b.agentId),
  );

  for (const entry of sortedEntries) {
    let remainingAllowanceStroops: bigint | null = null;
    let overAllowanceStroops = 0n;

    if (entry.allowanceStroops === null) {
      entry.discrepancies.push({
        code: "MISSING_ALLOWANCE",
        roundId: entry.roundId,
        agentId: entry.agentId,
        txRef: null,
        detail: "no mandate appraisal allowance supplied for this round and agent",
      });
    } else {
      remainingAllowanceStroops = entry.allowanceStroops - entry.confirmedSpentStroops;
      if (remainingAllowanceStroops < 0n) {
        overAllowanceStroops = -remainingAllowanceStroops;
        entry.discrepancies.push({
          code: "ALLOWANCE_EXCEEDED",
          roundId: entry.roundId,
          agentId: entry.agentId,
          txRef: null,
          detail: `confirmed spend ${entry.confirmedSpentStroops} exceeds allowance ${entry.allowanceStroops} by ${overAllowanceStroops} stroops`,
        });
      }
    }

    totalConfirmedSpentStroops += entry.confirmedSpentStroops;
    allDiscrepancies.push(...entry.discrepancies);

    finalEntries.push({
      roundId: entry.roundId,
      agentId: entry.agentId,
      allowanceStroops: entry.allowanceStroops,
      confirmedSpentStroops: entry.confirmedSpentStroops,
      remainingAllowanceStroops,
      overAllowanceStroops,
      confirmedCount: entry.confirmedCount,
      duplicateCount: entry.duplicateCount,
      confirmedTxRefs: [...entry.confirmedTxRefs].sort(compareStrings),
      failed: {
        count: entry.failed.count,
        totalAmountStroops: entry.failed.totalAmountStroops,
        txRefs: [...entry.failed.txRefs].sort(compareStrings),
      },
      unknown: {
        count: entry.unknown.count,
        totalAmountStroops: entry.unknown.totalAmountStroops,
        txRefs: [...entry.unknown.txRefs].sort(compareStrings),
      },
      conflicting: {
        count: entry.conflicting.count,
        totalAmountStroops: entry.conflicting.totalAmountStroops,
        txRefs: [...entry.conflicting.txRefs].sort(compareStrings),
      },
      discrepancies: entry.discrepancies,
    });
  }

  return {
    totalRecords: records.length,
    entryCount: finalEntries.length,
    totalConfirmedSpentStroops,
    hasDiscrepancies: allDiscrepancies.length > 0,
    entries: finalEntries,
    discrepancies: allDiscrepancies,
  };
}

export function serializeSpendingLedger(ledger: SpendingLedger): string {
  return JSON.stringify(
    ledger,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

export function formatSpendingLedgerReport(ledger: SpendingLedger): string {
  const lines: string[] = [];
  lines.push(
    `Appraisal spending ledger: ${ledger.entryCount} round-agent entries, ${ledger.totalRecords} records, total confirmed=${formatStroops(ledger.totalConfirmedSpentStroops)} USDC (${ledger.totalConfirmedSpentStroops} stroops)`,
  );

  for (const entry of ledger.entries) {
    lines.push("");
    const allowanceText =
      entry.allowanceStroops === null
        ? "missing"
        : `${formatStroops(entry.allowanceStroops)} USDC (${entry.allowanceStroops} stroops)`;
    const remainingText =
      entry.remainingAllowanceStroops === null
        ? "unknown"
        : `${formatStroops(entry.remainingAllowanceStroops)} USDC (${entry.remainingAllowanceStroops} stroops)`;
    lines.push(`Round ${entry.roundId} — Agent ${entry.agentId}`);
    lines.push(
      `  confirmed: ${formatStroops(entry.confirmedSpentStroops)} USDC (${entry.confirmedSpentStroops} stroops, count=${entry.confirmedCount}, duplicates=${entry.duplicateCount})`,
    );
    lines.push(`  allowance: ${allowanceText} | remaining: ${remainingText}`);
    lines.push(
      `  buckets: failed=${entry.failed.count} (${entry.failed.totalAmountStroops} stroops), unknown=${entry.unknown.count} (${entry.unknown.totalAmountStroops} stroops), conflicting=${entry.conflicting.count} (${entry.conflicting.totalAmountStroops} stroops)`,
    );
    for (const d of entry.discrepancies) {
      lines.push(`  - [${d.code}] ${d.detail}`);
    }
  }

  return lines.join("\n");
}
