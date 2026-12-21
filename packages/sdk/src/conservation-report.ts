// Copyright (c) 2026 Sub Rosa contributors
// Operator-facing presentation of an escrow conservation report.
//
// `evaluateEscrowConservation` answers "does this balance?". An operator who
// sees "no" needs to know by how much, in which operation, and whether the
// answer can be trusted. This module turns the report into that explanation
// without touching it: the source report is only read.
//
// Everything here is exact integer arithmetic on bigint units. Nothing goes
// through `number`, so a difference of one unit is shown as one unit however
// large the escrow is, and the view serialises to JSON without losing digits.

import type {
  EscrowConservationIssueCode,
  EscrowConservationPhase,
  EscrowConservationReport,
} from "./conservation.js";

/** USDC on Stellar has 7 decimal places: 1 USDC = 10_000_000 units. */
const DEFAULT_DECIMALS = 7;
const MAX_DECIMALS = 18;

/** How many bidders the text renderer names per issue before saying "+N more". */
const TEXT_BIDDERS_SHOWN = 3;

/**
 * - `evidence`: the walk of the bidder index cannot be trusted, so the totals
 *   may be wrong or partial. Nothing about the balance is verified.
 * - `state`: the evidence is complete but the round is not in a state the
 *   operation accepts, or a bid is already settled.
 * - `imbalance`: the escrow does not add up; derived from complete evidence.
 */
export type EscrowIssueCategory = "evidence" | "state" | "imbalance";

/**
 * - `balanced`: every unit held is accounted for.
 * - `verified_mismatch`: the evidence is complete and the books do not balance.
 * - `incomplete_evidence`: the evidence is unreliable; the figures below are
 *   what the walk saw, not a verified imbalance.
 */
export type EscrowConservationVerdict = "balanced" | "verified_mismatch" | "incomplete_evidence";

const CATEGORY: Record<EscrowConservationIssueCode, EscrowIssueCategory> = {
  page_total_drift: "evidence",
  duplicate_bidder: "evidence",
  page_count_mismatch: "evidence",
  cursor_stalled: "evidence",
  bid_state_missing: "evidence",
  index_mismatch: "evidence",
  winner_not_indexed: "evidence",
  escrow_locked: "evidence",
  bidder_already_settled: "state",
  round_wrong_status: "state",
  no_winner: "state",
  escrow_stranded: "imbalance",
};

const CATEGORY_ORDER: Record<EscrowIssueCategory, number> = { evidence: 0, state: 1, imbalance: 2 };

/** A code this module does not know is treated as unreliable evidence, never as verified. */
function categoryOf(code: string): EscrowIssueCategory {
  return Object.hasOwn(CATEGORY, code) ? CATEGORY[code as EscrowConservationIssueCode] : "evidence";
}

/** An exact amount: the integer units as a decimal string, and the same value in USDC. */
export interface EscrowAmountView {
  /** Integer units as a decimal string. Parse with `BigInt(units)`. */
  units: string;
  /** The same value with the decimal point placed, e.g. `"12.0000001"`. Signed when a difference. */
  usdc: string;
}

export interface EscrowIssueGroupView {
  /** The issue code, as reported. */
  code: string;
  category: EscrowIssueCategory;
  /** How many times the code occurs in the report. */
  count: number;
  /** Distinct bidder addresses named by this code, in report order. */
  bidders: string[];
  /** The first message reported for this code. */
  message: string;
}

/** A JSON-safe explanation of one report: every field is a string, number or boolean. */
export interface EscrowConservationView {
  phase: EscrowConservationPhase;
  verdict: EscrowConservationVerdict;
  conserved: boolean;
  bidders: number;
  /** Decimal places used for the `usdc` fields. */
  decimals: number;
  amounts: {
    /** Escrow the index holds. */
    escrowHeld: EscrowAmountView;
    /** Escrow returned to bidders who did not win. */
    refundable: EscrowAmountView;
    /** Escrow paid to the operator. */
    payable: EscrowAmountView;
    /** The winner's whole escrow. */
    winnerEscrow: EscrowAmountView;
    /** What the operation moves: refunds plus the winner's whole escrow. */
    moved: EscrowAmountView;
  };
  differences: {
    /** `escrowHeld - moved`. Positive: stays locked. Negative: more would move than is held. */
    unaccounted: EscrowAmountView;
    /** `winnerEscrow - payable`, returned to the winner. Negative: the payout is under-collateralised. */
    winnerSurplus: EscrowAmountView;
  };
  /** Grouped by code; evidence problems first, then state, then imbalance, then by code. */
  issues: EscrowIssueGroupView[];
  /** One sentence for a log line or a banner. */
  summary: string;
}

export interface DescribeEscrowConservationOptions {
  /** The operation the report belongs to. */
  phase: EscrowConservationPhase;
  /** Decimal places of the asset: 7 for USDC on Stellar (default). */
  decimals?: number;
}

function formatUnits(units: bigint, decimals: number, signed: boolean): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const base = 10n ** BigInt(decimals);
  const fraction = abs % base;
  const digits =
    decimals === 0
      ? `${abs / base}`
      : `${abs / base}.${fraction.toString().padStart(decimals, "0")}`;
  if (negative) return `-${digits}`;
  return signed && abs !== 0n ? `+${digits}` : digits;
}

function amount(units: bigint, decimals: number, signed = false): EscrowAmountView {
  return { units: units.toString(), usdc: formatUnits(units, decimals, signed) };
}

function groupIssues(report: EscrowConservationReport): EscrowIssueGroupView[] {
  const groups = new Map<string, EscrowIssueGroupView>();
  for (const issue of report.issues) {
    let group = groups.get(issue.code);
    if (!group) {
      group = {
        code: issue.code,
        category: categoryOf(issue.code),
        count: 0,
        bidders: [],
        message: issue.message,
      };
      groups.set(issue.code, group);
    }
    group.count += 1;
    if (issue.bidder !== undefined && !group.bidders.includes(issue.bidder)) {
      group.bidders.push(issue.bidder);
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
  );
}

function summarise(
  verdict: EscrowConservationVerdict,
  phase: EscrowConservationPhase,
  view: Pick<EscrowConservationView, "amounts" | "differences" | "issues">,
  raw: { unaccounted: bigint; winnerSurplus: bigint },
  decimals: number,
): string {
  const { issues, amounts, differences } = view;
  if (verdict === "balanced") {
    return `${phase} balances: ${amounts.escrowHeld.usdc} USDC held, all of it moved`;
  }
  if (verdict === "incomplete_evidence") {
    const evidence = issues.filter((g) => g.category === "evidence");
    const problems = evidence.reduce((n, g) => n + g.count, 0);
    return (
      `${phase} evidence is incomplete (${problems} ${problems === 1 ? "problem" : "problems"} ` +
      `in ${evidence.length} ${evidence.length === 1 ? "kind" : "kinds"}); ` +
      `the imbalance cannot be verified`
    );
  }
  const parts: string[] = [];
  if (raw.unaccounted > 0n) {
    parts.push(`${amounts.escrowHeld.usdc} USDC is held but only ${amounts.moved.usdc} moves: ${differences.unaccounted.usdc} USDC stays locked`);
  } else if (raw.unaccounted < 0n) {
    parts.push(`${amounts.moved.usdc} USDC moves but only ${amounts.escrowHeld.usdc} is held: ${differences.unaccounted.usdc} USDC has no escrow behind it`);
  }
  if (raw.winnerSurplus < 0n) {
    parts.push(`the winner's escrow is short of the payout by ${formatUnits(-raw.winnerSurplus, decimals, false)} USDC`);
  }
  if (parts.length === 0) {
    const state = issues.filter((g) => g.category === "state").map((g) => g.code);
    parts.push(`the amounts balance but the round is blocked (${state.join(", ") || "see issues"})`);
  }
  return `${phase} would fail: ${parts.join("; ")}`;
}

/**
 * Explain a conservation report for an operator.
 *
 * The report is only read. The result is a new, JSON-safe object: amounts are
 * decimal strings of exact integer units, so `JSON.stringify(view)` loses
 * nothing however large the escrow.
 *
 * `phase` says which operation the report belongs to; the report itself does
 * not carry it. When the report has any evidence-class issue (a drifting page
 * total, a stalled cursor, a missing bid state, ...), the verdict is
 * `incomplete_evidence` and the figures are what the walk saw, not a verified
 * imbalance. Otherwise a report that does not balance is a `verified_mismatch`.
 */
export function describeEscrowConservation(
  report: EscrowConservationReport,
  options: DescribeEscrowConservationOptions,
): EscrowConservationView {
  const decimals = options.decimals ?? DEFAULT_DECIMALS;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new RangeError(`decimals must be an integer from 0 to ${MAX_DECIMALS}, got ${decimals}`);
  }

  const winnerEscrow = report.winnerEscrow ?? 0n;
  const moved = report.refundable + winnerEscrow;
  const issues = groupIssues(report);
  const hasEvidenceProblem = issues.some((g) => g.category === "evidence");
  const verdict: EscrowConservationVerdict = hasEvidenceProblem
    ? "incomplete_evidence"
    : report.conserved
      ? "balanced"
      : "verified_mismatch";

  const parts = {
    amounts: {
      escrowHeld: amount(report.escrowHeld, decimals),
      refundable: amount(report.refundable, decimals),
      payable: amount(report.payable, decimals),
      winnerEscrow: amount(winnerEscrow, decimals),
      moved: amount(moved, decimals),
    },
    differences: {
      unaccounted: amount(report.stranded, decimals, true),
      winnerSurplus: amount(report.surplus, decimals, true),
    },
    issues,
  };

  return {
    phase: options.phase,
    verdict,
    conserved: report.conserved,
    bidders: report.bidders,
    decimals,
    ...parts,
    summary: summarise(verdict, options.phase, parts, {
      unaccounted: report.stranded,
      winnerSurplus: report.surplus,
    }, decimals),
  };
}

const VERDICT_LABEL: Record<EscrowConservationVerdict, string> = {
  balanced: "BALANCED",
  verified_mismatch: "VERIFIED MISMATCH",
  incomplete_evidence: "INCOMPLETE EVIDENCE",
};

function withUnits(a: EscrowAmountView): string {
  const plus = a.usdc.startsWith("+") ? "+" : "";
  const noun = a.units === "1" || a.units === "-1" ? "unit" : "units";
  return `${a.usdc} USDC (${plus}${a.units} ${noun})`;
}

/**
 * A compact, line-per-fact rendering of a view, for a terminal or a log.
 * Pure: the same view always gives the same text.
 */
export function renderEscrowConservationText(view: EscrowConservationView): string {
  const unverified = view.verdict === "incomplete_evidence";
  const lines: string[] = [
    `${view.phase}: ${VERDICT_LABEL[view.verdict]} (${view.bidders} ${view.bidders === 1 ? "bidder" : "bidders"})`,
    `  held ${view.amounts.escrowHeld.usdc} USDC, moves ${view.amounts.moved.usdc}` +
      ` = refunds ${view.amounts.refundable.usdc} + winner ${view.amounts.winnerEscrow.usdc}` +
      ` (payout ${view.amounts.payable.usdc})`,
  ];
  if (view.verdict !== "balanced") {
    const unaccounted = BigInt(view.differences.unaccounted.units);
    const meaning =
      unaccounted > 0n ? "stays locked" : unaccounted < 0n ? "has no escrow behind it" : "none";
    lines.push(
      `  unaccounted ${withUnits(view.differences.unaccounted)}` +
        (unverified ? ", unverified" : unaccounted === 0n ? "" : `: ${meaning}`),
    );
    if (BigInt(view.differences.winnerSurplus.units) < 0n) {
      lines.push(`  winner short of payout by ${view.differences.winnerSurplus.usdc.slice(1)} USDC`);
    }
  }
  if (view.issues.length > 0) {
    lines.push("  issues:");
    for (const group of view.issues) {
      const shown = group.bidders.slice(0, TEXT_BIDDERS_SHOWN);
      const more = group.bidders.length - shown.length;
      const who =
        shown.length > 0 ? ` (${shown.join(", ")}${more > 0 ? `, +${more} more` : ""})` : "";
      lines.push(`    [${group.category}] ${group.code} x${group.count}${who}`);
    }
  }
  return lines.join("\n");
}
