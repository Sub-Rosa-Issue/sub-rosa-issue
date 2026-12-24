// Copyright (c) 2026 Sub Rosa contributors
// Local, offline example of `previewBiddingSchedule` — rehearsal diagnostics
// only. Never touches the network and never performs the live mandate,
// appraisal-spend or commit-eligibility checks the agent runs for real.
import { createLogger } from "@sub-rosa/logging";
import { systemClock } from "@sub-rosa/time";

import { previewBiddingSchedule, type SessionMandate } from "./mandate.js";

const diagnostics = createLogger("services.agent.src.schedule-preview");

/** A mandate shaped enough to preview a schedule against — not a real, signed one. */
function exampleMandate(overrides: Partial<SessionMandate> = {}): SessionMandate {
  const now = systemClock.nowSeconds();
  return {
    version: 1,
    principal: "GEXAMPLEPRINCIPAL",
    sessionKey: "GEXAMPLESESSION",
    contractId: "CEXAMPLE",
    roundId: "1",
    itemRef: "item-1",
    basePriceUsdc: 100,
    maxBidStroops: "1000000000",
    maxEscrowStroops: "1000000000",
    maxAppraisalSpendStroops: "10000000",
    appraisalPriceStroops: "10000000",
    commitDeadline: now + 300,
    issuedAt: now,
    expiresAt: now + 600,
    signature: "",
    ...overrides,
  };
}

function runExample(label: string, mandate: SessionMandate, nowSeconds: number, estimatedAppraisalSeconds: number, estimatedCommitPrepSeconds: number) {
  const preview = previewBiddingSchedule({
    mandate,
    nowSeconds,
    estimatedAppraisalSeconds,
    estimatedCommitPrepSeconds,
  });
  diagnostics.info("schedule-preview-example", label, { preview: JSON.stringify(preview, null, 2) });
  return preview;
}

function main() {
  const now = systemClock.nowSeconds();

  // Safe schedule: plenty of slack at every stage.
  runExample("safe schedule", exampleMandate(), now, 20, 10);

  // A stage ending exactly at expiry (commitDeadline == expiresAt here).
  const tight = exampleMandate({ commitDeadline: now + 30, expiresAt: now + 30 });
  runExample("stage ends exactly at expiry", tight, now, 20, 10);

  // An earlier commit cutoff than the mandate's own expiry.
  const earlyCutoff = exampleMandate({ commitDeadline: now + 15, expiresAt: now + 600 });
  runExample("earlier commit cutoff", earlyCutoff, now, 20, 10);

  // A not-yet-valid session (rehearsing before the mandate's issuedAt).
  const future = exampleMandate({ issuedAt: now + 100, commitDeadline: now + 400, expiresAt: now + 700 });
  runExample("not-yet-valid session", future, now, 20, 10);

  // Invalid duration input.
  runExample("invalid duration", exampleMandate(), now, -5, 10);
}

const isCli =
  typeof process !== "undefined" &&
  Boolean(
    process.argv[1] &&
      (process.argv[1].endsWith("schedule-preview.ts") ||
        process.argv[1].endsWith("schedule-preview.js") ||
        process.argv[1].endsWith("schedule-preview")),
  );

if (isCli) {
  main();
}
