// Offline example: aggregate simulated costs for one round.
//
//   pnpm --filter @sub-rosa/sdk exec tsx scripts/preflight-cost-example.ts
//
// No RPC, no key. The results below stand in for what `evaluatePreflight`
// returns; swap in real ones to size your own integration demo.

import { summarizePreflightCosts, type PreflightCostInput } from "../src/preflight-cost.js";

export const EXAMPLE_ROUND: PreflightCostInput[] = [
  { ok: true, operation: "create_round", fee: { transactionFee: 100, minResourceFee: 52_000n }, resources: { instructions: 4_100_000, readOnlyEntries: 3, readWriteEntries: 2 } },
  { ok: true, operation: "commit", fee: { transactionFee: 100, minResourceFee: 31_000n }, resources: { instructions: 2_300_000, readOnlyEntries: 2, readWriteEntries: 2 } },
  { ok: true, operation: "reveal", fee: { transactionFee: 100, minResourceFee: 40_000n }, resources: { instructions: 3_000_000, readOnlyEntries: 3, readWriteEntries: 2 } },
  { ok: true, operation: "reveal", fee: { transactionFee: 100, minResourceFee: 44_000n }, resources: { instructions: 3_400_000, readOnlyEntries: 3, readWriteEntries: 3 } },
  // A reveal whose simulation reported no resource estimate: counted, but incomplete.
  { ok: true, operation: "reveal", fee: { transactionFee: 100, minResourceFee: 41_000n } },
  // A settle that failed in simulation: listed separately, never summed.
  { ok: false, operation: "settle", fee: { transactionFee: 100 }, error: { kind: "contract_error", message: "Contract rejected call: reveal window still open" } },
];

if (process.argv[1]?.endsWith("preflight-cost-example.ts")) {
  process.stdout.write(`${JSON.stringify(summarizePreflightCosts(EXAMPLE_ROUND), null, 2)}\n`);
}
