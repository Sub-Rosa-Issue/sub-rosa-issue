// SPDX-License-Identifier: MIT
// Offline comparison of two exports of one round receipt (issue #711).
//
// Two exports of one auction can differ harmlessly (export timestamp,
// artifact checksum) while a changed participant set, event log, or outcome
// is material. This helper verifies both receipts offline first, requires
// them to describe the same network/contract/round, then reports a stable,
// categorised diff. Nonces and sealed evidence payloads are never copied
// into the result: a change there is reported with redacted values only.

import type { RoundReceipt } from "./receipt.js";
import { verifyReceipt, type VerificationIssue } from "./verify.js";

/** Distinct comparison outcomes. */
export type ReceiptComparisonStatus = "equivalent" | "changed" | "rejected";

/** Where a difference belongs. `export-metadata` differences are harmless
 *  re-export noise; every other category is material. */
export type ReceiptChangeCategory =
  | "export-metadata"
  | "round-parameters"
  | "participant-membership"
  | "event-order"
  | "outcome";

/** A JSON-safe field value as reported in a change. Sensitive values
 *  (nonces, sealed payloads) are replaced with `"[redacted]"`. */
export type ReceiptChangeValue = string | number | boolean | null;

export interface ReceiptChange {
  category: ReceiptChangeCategory;
  /** Stable field path, e.g. "winner", "bidders", "events[3].ledger",
   *  "bids.GABC….escrow". */
  path: string;
  left: ReceiptChangeValue;
  right: ReceiptChangeValue;
}

/** Why a comparison was rejected before any diff was produced. */
export interface ReceiptComparisonRejection {
  /** Which input failed, or "identity" when the two receipts do not
   *  describe the same network/contract/round. */
  side: "left" | "right" | "identity";
  code: string;
  message: string;
  path?: string;
}

export interface ReceiptComparisonResult {
  status: ReceiptComparisonStatus;
  /** Identity both receipts were required to share; null fields when the
   *  inputs disagreed or were rejected before identity could be read. */
  identity: {
    network: string | null;
    contractId: string | null;
    roundId: string | null;
  };
  /** Harmless re-export differences (export timestamp, artifact checksum). */
  metadataChanges: ReceiptChange[];
  /** Material differences, in stable category-then-path order. */
  materialChanges: ReceiptChange[];
  /** Non-empty exactly when `status` is "rejected". */
  rejections: ReceiptComparisonRejection[];
}

const REDACTED = "[redacted]";

const CATEGORY_ORDER: Record<ReceiptChangeCategory, number> = {
  "export-metadata": 0,
  "round-parameters": 1,
  "participant-membership": 2,
  "event-order": 3,
  outcome: 4,
};

function sortChanges(changes: ReceiptChange[]): ReceiptChange[] {
  return changes.sort((a, b) => {
    const byCategory = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category];
    if (byCategory !== 0) return byCategory;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

function verificationRejections(
  side: "left" | "right",
  issues: VerificationIssue[],
): ReceiptComparisonRejection[] {
  return issues
    .filter((issue) => issue.severity === "error")
    .map((issue) => ({
      side,
      code: issue.code,
      message: issue.message,
      ...(issue.path ? { path: issue.path } : {}),
    }));
}

/**
 * Compare two round receipts offline.
 *
 * Both receipts must pass {@link verifyReceipt} and agree on network,
 * contract, and round; otherwise the result is `rejected` and no diff is
 * produced. When only export metadata differs the receipts are
 * `equivalent`; any material difference makes them `changed`.
 */
export function compareReceipts(
  left: RoundReceipt,
  right: RoundReceipt,
): ReceiptComparisonResult {
  const identity = {
    network: left.network === right.network ? left.network : null,
    contractId: left.contractId === right.contractId ? left.contractId : null,
    roundId: left.roundId === right.roundId ? left.roundId : null,
  };

  // Verify both inputs before comparing them: a diff against an invalid
  // receipt would launder tampered evidence into a "change" report.
  const rejections: ReceiptComparisonRejection[] = [
    ...verificationRejections("left", verifyReceipt(left).issues),
    ...verificationRejections("right", verifyReceipt(right).issues),
  ];
  if (rejections.length > 0) {
    return { status: "rejected", identity, metadataChanges: [], materialChanges: [], rejections };
  }

  const identityFields = [
    ["network", left.network, right.network],
    ["contractId", left.contractId, right.contractId],
    ["roundId", left.roundId, right.roundId],
  ] as const;
  for (const [path, l, r] of identityFields) {
    if (l !== r) {
      rejections.push({
        side: "identity",
        code: `identity_mismatch_${path}`,
        message: `receipts describe different ${path} values: ${l} vs ${r}`,
        path,
      });
    }
  }
  if (rejections.length > 0) {
    return { status: "rejected", identity, metadataChanges: [], materialChanges: [], rejections };
  }

  const metadataChanges: ReceiptChange[] = [];
  const materialChanges: ReceiptChange[] = [];
  const compare = (
    category: ReceiptChangeCategory,
    path: string,
    l: ReceiptChangeValue,
    r: ReceiptChangeValue,
  ) => {
    if (l === r) return;
    const change = { category, path, left: l, right: r };
    if (category === "export-metadata") metadataChanges.push(change);
    else materialChanges.push(change);
  };
  const compareSensitive = (
    category: ReceiptChangeCategory,
    path: string,
    l: string | null,
    r: string | null,
  ) => {
    if (l === r) return;
    materialChanges.push({
      category,
      path,
      left: l === null ? null : REDACTED,
      right: r === null ? null : REDACTED,
    });
  };

  // ── Export metadata (harmless re-export noise) ─────────────────────────
  compare("export-metadata", "exportedAt", left.exportedAt, right.exportedAt);
  compare(
    "export-metadata",
    "artifactChecksum",
    left.artifactChecksum ?? null,
    right.artifactChecksum ?? null,
  );

  // ── Round parameters ───────────────────────────────────────────────────
  compare("round-parameters", "version", left.version, right.version);
  compare("round-parameters", "itemRef", left.itemRef, right.itemRef);
  compare("round-parameters", "revealRound", left.revealRound, right.revealRound);
  compare("round-parameters", "clearingRule", left.clearingRule, right.clearingRule);
  compare("round-parameters", "commitDeadline", left.commitDeadline, right.commitDeadline);
  compare("round-parameters", "revealDeadline", left.revealDeadline, right.revealDeadline);
  compare("round-parameters", "operator", left.operator, right.operator);
  compare("round-parameters", "auditorPubkey", left.auditorPubkey, right.auditorPubkey);

  // ── Participant membership ─────────────────────────────────────────────
  const leftBidders = new Set(left.bidders);
  const rightBidders = new Set(right.bidders);
  for (const bidder of [...leftBidders].sort()) {
    if (!rightBidders.has(bidder)) {
      materialChanges.push({
        category: "participant-membership",
        path: `bidders.${bidder}`,
        left: bidder,
        right: null,
      });
    }
  }
  for (const bidder of [...rightBidders].sort()) {
    if (!leftBidders.has(bidder)) {
      materialChanges.push({
        category: "participant-membership",
        path: `bidders.${bidder}`,
        left: null,
        right: bidder,
      });
    }
  }
  if (
    leftBidders.size === rightBidders.size &&
    left.bidders.some((bidder, i) => bidder !== right.bidders[i])
  ) {
    // Same members, different on-chain index order — order breaks ties, so
    // this is material even though membership is unchanged.
    materialChanges.push({
      category: "participant-membership",
      path: "bidders",
      left: left.bidders.join(","),
      right: right.bidders.join(","),
    });
  }

  // ── Per-bidder lifecycle evidence ──────────────────────────────────────
  for (const bidder of [...leftBidders].filter((b) => rightBidders.has(b)).sort()) {
    const l = left.bids[bidder]!;
    const r = right.bids[bidder]!;
    const prefix = `bids.${bidder}`;
    compare("outcome", `${prefix}.commitment`, l.commitment, r.commitment);
    compare("outcome", `${prefix}.escrow`, l.escrow, r.escrow);
    compare("outcome", `${prefix}.revealedValue`, l.revealedValue, r.revealedValue);
    compareSensitive("outcome", `${prefix}.nonce`, l.nonce, r.nonce);
    compare("outcome", `${prefix}.hashValid`, l.hashValid, r.hashValid);
    compare("outcome", `${prefix}.valid`, l.valid, r.valid);
    compare("outcome", `${prefix}.settled`, l.settled, r.settled);
    compareSensitive(
      "outcome",
      `${prefix}.evidence.ciphertext`,
      l.evidence?.ciphertext ?? null,
      r.evidence?.ciphertext ?? null,
    );
    compareSensitive(
      "outcome",
      `${prefix}.evidence.auditorBlob`,
      l.evidence?.auditorBlob ?? null,
      r.evidence?.auditorBlob ?? null,
    );
  }

  // ── Event order / lifecycle log ────────────────────────────────────────
  const eventCount = Math.max(left.events.length, right.events.length);
  for (let i = 0; i < eventCount; i++) {
    const l = left.events[i];
    const r = right.events[i];
    if (!l || !r) {
      materialChanges.push({
        category: "event-order",
        path: `events[${i}]`,
        left: l ? `${l.name}@${l.ledger}` : null,
        right: r ? `${r.name}@${r.ledger}` : null,
      });
      continue;
    }
    compare("event-order", `events[${i}].name`, l.name, r.name);
    compare("event-order", `events[${i}].ledger`, l.ledger, r.ledger);
    compare("event-order", `events[${i}].phase`, l.phase, r.phase);
    compare("event-order", `events[${i}].roundId`, l.roundId, r.roundId);
    compare("event-order", `events[${i}].topics`, l.topics.join(","), r.topics.join(","));
  }

  // ── Outcome ────────────────────────────────────────────────────────────
  compare("outcome", "winner", left.winner, right.winner);
  compare("outcome", "winningValue", left.winningValue, right.winningValue);
  compare("outcome", "status", left.status, right.status);

  sortChanges(metadataChanges);
  sortChanges(materialChanges);
  return {
    status: materialChanges.length === 0 ? "equivalent" : "changed",
    identity,
    metadataChanges,
    materialChanges,
    rejections: [],
  };
}
