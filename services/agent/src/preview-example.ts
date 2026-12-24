// Copyright (c) 2026 Sub Rosa contributors
import { createLogger } from "@sub-rosa/logging";
import { previewMandateScenarios, type SessionMandate } from "./index.js";

const diagnostics = createLogger("agent.preview-example");

const mandate: SessionMandate = {
  version: 1,
  principal: "G".repeat(56),
  sessionKey: "G".repeat(56),
  contractId: "C".repeat(56),
  roundId: "7",
  itemRef: "sub-rosa://synthetic/item",
  basePriceUsdc: 100,
  maxBidStroops: "1000000000",
  maxEscrowStroops: "1200000000",
  maxAppraisalSpendStroops: "10000000",
  appraisalPriceStroops: "1000000",
  commitDeadline: 1_700_003_600,
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_003_600,
  signature: "synthetic",
};

const preview = previewMandateScenarios({
  mandate,
  now: 1_700_000_000,
  spentSoFarStroops: 100_000n,
  appraisalResults: [
    { label: "below bid cap", suggestedMaxBid: 99.9999999 },
    { label: "at bid cap", suggestedMaxBid: 100 },
    { label: "above bid cap", suggestedMaxBid: 100.0000001 },
  ],
});

diagnostics.info(
  "mandate-preview",
  JSON.stringify(preview, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
    2),
);
