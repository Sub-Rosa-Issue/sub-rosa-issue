// Copyright (c) 2026 Sub Rosa contributors
// Runnable example: explain two synthetic escrow conservation reports.
//
//   pnpm --filter @sub-rosa/sdk run example:conservation
//
// Nothing here touches a network or a key. The reports are built from numbers,
// the way a keeper builds them from a walk of the bidder index.

import { pathToFileURL } from "node:url";

import {
  describeEscrowConservation,
  evaluateEscrowConservation,
  renderEscrowConservationText,
} from "../src/index.js";

const USDC = 10_000_000n;

/** A settle where one unit of escrow would stay locked: complete evidence, a verified mismatch. */
export function syntheticSettleReport() {
  return evaluateEscrowConservation({
    bidders: 4,
    escrowHeld: 1000n * USDC + 1n,
    refundable: 600n * USDC,
    payable: 300n * USDC,
    winnerEscrow: 400n * USDC,
  });
}

/** A void whose bidder index could not be read to the end: incomplete evidence. */
export function syntheticVoidReport() {
  return evaluateEscrowConservation({
    bidders: 3,
    escrowHeld: 90n * USDC,
    refundable: 60n * USDC,
    payable: 0n,
    winnerEscrow: 0n,
    issues: [
      {
        code: "bid_state_missing",
        message: "indexed bidder GBBBB has no bid state",
        bidder: "GBBBB",
      },
      {
        code: "cursor_stalled",
        message: "next_cursor 100 did not advance past 100",
      },
    ],
  });
}

/** The example's whole output, as text. */
export function renderConservationExample(): string {
  const settle = describeEscrowConservation(syntheticSettleReport(), { phase: "settle" });
  const voided = describeEscrowConservation(syntheticVoidReport(), { phase: "void" });

  return [
    renderEscrowConservationText(settle),
    "",
    renderEscrowConservationText(voided),
    "",
    "settle as JSON (amounts are exact integer strings):",
    JSON.stringify(settle, null, 2),
    "",
  ].join("\n");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(renderConservationExample());
}
