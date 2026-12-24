// Copyright (c) 2026 Sub Rosa contributors
// Read-only settlement breakdown computed from a validated dashboard snapshot.
// All arithmetic is performed in exact 7-decimal stroops (bigint).

import type { DashboardData, RoundStatus } from "./types";

export const STROOPS_PER_USDC = 10_000_000n;
export const USDC_DECIMALS = 7;

export const SETTLEMENT_DISCLAIMER =
  "Dashboard calculation from snapshot — not on-chain verification." as const;

export type SettlementBreakdownStatus =
  | "hidden"
  | "incomplete"
  | "balanced"
  | "gap";

export interface SettlementBreakdown {
  readonly roundId: number;
  readonly roundStatus: RoundStatus;
  readonly status: SettlementBreakdownStatus;
  readonly isOnChainVerification: false;
  readonly disclaimer: typeof SETTLEMENT_DISCLAIMER;
  readonly escrowTotalStroops: bigint | null;
  readonly operatorReceivedStroops: bigint | null;
  readonly refundsStroops: bigint | null;
  readonly contractBalanceStroops: bigint | null;
  readonly allocatedTotalStroops: bigint | null;
  /**
   * Escrow total minus reported allocation (`operator + refunds + balance`).
   * Positive means escrow is unaccounted for; negative means reported
   * allocation exceeds escrow.
   */
  readonly differenceStroops: bigint | null;
  readonly missingInputs: readonly string[];
  /** Always false: sealed bid values and blobs are never read or surfaced. */
  readonly sealedValuesIncluded: false;
}

/**
 * Expand a finite non-negative JS number into an exact plain decimal string
 * (handling scientific notation such as `1e-7`).
 */
function numberToDecimalString(value: number): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const raw = String(value);
  if (!raw.includes("e") && !raw.includes("E")) {
    return raw;
  }
  const match = raw.match(/^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!match) return null;
  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  const exp = Number(match[3]!);
  if (!Number.isSafeInteger(exp)) return null;

  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `0.${"0".repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${"0".repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Convert a non-negative finite USDC number to exact 7-decimal stroops (bigint).
 * Returns `null` for missing, invalid, negative, non-finite, or sub-stroop values.
 */
export function usdcNumberToExactStroops(
  value: number | null | undefined,
): bigint | null {
  if (value === null || value === undefined) return null;
  const decimal = numberToDecimalString(value);
  if (decimal === null) return null;

  const [wholeRaw, fracRaw = ""] = decimal.split(".");
  if (!wholeRaw || !/^\d+$/.test(wholeRaw) || !/^\d*$/.test(fracRaw)) {
    return null;
  }
  if (fracRaw.length > USDC_DECIMALS) {
    const extra = fracRaw.slice(USDC_DECIMALS);
    if (!/^0*$/.test(extra)) {
      return null;
    }
  }
  const paddedFrac = fracRaw.slice(0, USDC_DECIMALS).padEnd(USDC_DECIMALS, "0");
  return BigInt(wholeRaw) * STROOPS_PER_USDC + BigInt(paddedFrac);
}

/**
 * Format exact stroops as a readable USDC decimal string without losing
 * sub-cent precision (e.g. `1n` -> `"0.0000001"`, `700_0000000n` -> `"700.00"`).
 */
export function formatStroopsUsdc(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_USDC;
  const frac = (abs % STROOPS_PER_USDC).toString().padStart(USDC_DECIMALS, "0");
  const trimmedFrac = frac.replace(/0+$/, "");
  const displayFrac = trimmedFrac.length < 2 ? frac.slice(0, 2) : trimmedFrac;
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${wholeFormatted}.${displayFrac}`;
}

/**
 * Build a typed, read-only settlement breakdown from a dashboard snapshot.
 *
 * Outcome details are withheld before `Settled` or `Voided`. Only public
 * escrow totals and reported settlement allocations are inspected; sealed bid
 * values are never read or returned.
 */
export function buildSettlementBreakdown(
  data: DashboardData,
): SettlementBreakdown {
  const roundId = data.meta.roundId;
  const roundStatus = data.round.status;

  if (roundStatus !== "Settled" && roundStatus !== "Voided") {
    return {
      roundId,
      roundStatus,
      status: "hidden",
      isOnChainVerification: false,
      disclaimer: SETTLEMENT_DISCLAIMER,
      escrowTotalStroops: null,
      operatorReceivedStroops: null,
      refundsStroops: null,
      contractBalanceStroops: null,
      allocatedTotalStroops: null,
      differenceStroops: null,
      missingInputs: [],
      sealedValuesIncluded: false,
    };
  }

  const missingInputs: string[] = [];

  let escrowTotalStroops: bigint | null = null;
  // An empty list is valid: a round nobody bid on can still be voided.
  if (!Array.isArray(data.bidders)) {
    missingInputs.push("bidders");
  } else {
    let sum = 0n;
    let allValid = true;
    for (let i = 0; i < data.bidders.length; i += 1) {
      const bidder = data.bidders[i];
      const escrow = usdcNumberToExactStroops(bidder?.escrowUsdc);
      if (escrow === null) {
        missingInputs.push(`bidders[${i}].escrowUsdc`);
        allValid = false;
      } else {
        sum += escrow;
      }
    }
    if (allValid) {
      escrowTotalStroops = sum;
    }
  }

  let operatorReceivedStroops: bigint | null = null;
  let refundsStroops: bigint | null = null;
  let contractBalanceStroops: bigint | null = null;

  if (!data.settlement) {
    missingInputs.push("settlement");
  } else {
    operatorReceivedStroops = usdcNumberToExactStroops(
      data.settlement.operatorReceivedUsdc,
    );
    if (operatorReceivedStroops === null) {
      missingInputs.push("settlement.operatorReceivedUsdc");
    }

    refundsStroops = usdcNumberToExactStroops(data.settlement.refundsUsdc);
    if (refundsStroops === null) {
      missingInputs.push("settlement.refundsUsdc");
    }

    contractBalanceStroops = usdcNumberToExactStroops(
      data.settlement.contractBalance,
    );
    if (contractBalanceStroops === null) {
      missingInputs.push("settlement.contractBalance");
    }
  }

  if (
    missingInputs.length > 0 ||
    escrowTotalStroops === null ||
    operatorReceivedStroops === null ||
    refundsStroops === null ||
    contractBalanceStroops === null
  ) {
    return {
      roundId,
      roundStatus,
      status: "incomplete",
      isOnChainVerification: false,
      disclaimer: SETTLEMENT_DISCLAIMER,
      escrowTotalStroops,
      operatorReceivedStroops,
      refundsStroops,
      contractBalanceStroops,
      allocatedTotalStroops: null,
      differenceStroops: null,
      missingInputs,
      sealedValuesIncluded: false,
    };
  }

  const allocatedTotalStroops =
    operatorReceivedStroops + refundsStroops + contractBalanceStroops;
  const differenceStroops = escrowTotalStroops - allocatedTotalStroops;

  return {
    roundId,
    roundStatus,
    status: differenceStroops === 0n ? "balanced" : "gap",
    isOnChainVerification: false,
    disclaimer: SETTLEMENT_DISCLAIMER,
    escrowTotalStroops,
    operatorReceivedStroops,
    refundsStroops,
    contractBalanceStroops,
    allocatedTotalStroops,
    differenceStroops,
    missingInputs: [],
    sealedValuesIncluded: false,
  };
}
