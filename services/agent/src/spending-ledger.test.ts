// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { usdcToStroops } from "./mandate.js";
import {
  buildSpendingLedger,
  formatSpendingLedgerReport,
  serializeSpendingLedger,
} from "./spending-ledger.js";

describe("buildSpendingLedger", () => {
  it("counts repeated confirmed settlements once per txRef and keeps failed/unknown separate", () => {
    const ledger = buildSpendingLedger(
      [
        {
          roundId: "1",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-100",
          amountUsdc: 0.25,
        },
        {
          roundId: "1",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-100",
          amountUsdc: 0.25,
        },
        {
          roundId: "1",
          agentId: "agent-alpha",
          status: "failed",
          txRef: "tx-101",
          amountUsdc: 0.25,
        },
        {
          roundId: "1",
          agentId: "agent-alpha",
          status: "unknown",
          txRef: "tx-102",
          amountUsdc: 0.1,
        },
      ],
      {
        allowances: [
          {
            roundId: "1",
            agentId: "agent-alpha",
            maxAppraisalSpendUsdc: 1.0,
          },
        ],
      },
    );

    assert.equal(ledger.entryCount, 1);
    const entry = ledger.entries[0]!;
    assert.equal(entry.confirmedCount, 1);
    assert.equal(entry.duplicateCount, 1);
    assert.equal(entry.confirmedSpentStroops, usdcToStroops(0.25));
    assert.equal(entry.remainingAllowanceStroops, usdcToStroops(0.75));
    assert.equal(entry.overAllowanceStroops, 0n);
    assert.equal(entry.failed.count, 1);
    assert.equal(entry.failed.totalAmountStroops, usdcToStroops(0.25));
    assert.equal(entry.unknown.count, 1);
    assert.equal(entry.unknown.totalAmountStroops, usdcToStroops(0.1));
    assert.equal(entry.conflicting.count, 0);
  });

  it("isolates two agents in the same round", () => {
    const ledger = buildSpendingLedger(
      [
        {
          roundId: "4",
          agentId: "agent-beta",
          status: "confirmed",
          txRef: "tx-b1",
          amountUsdc: 0.3,
        },
        {
          roundId: "4",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-a1",
          amountUsdc: 0.2,
        },
      ],
      {
        allowances: [
          { roundId: "4", agentId: "agent-alpha", maxAppraisalSpendUsdc: 0.5 },
          { roundId: "4", agentId: "agent-beta", maxAppraisalSpendUsdc: 1.0 },
        ],
      },
    );

    assert.equal(ledger.entryCount, 2);
    assert.equal(ledger.totalConfirmedSpentStroops, usdcToStroops(0.5));
    assert.deepEqual(
      ledger.entries.map((e) => [
        e.agentId,
        e.confirmedSpentStroops,
        e.remainingAllowanceStroops,
      ]),
      [
        ["agent-alpha", usdcToStroops(0.2), usdcToStroops(0.3)],
        ["agent-beta", usdcToStroops(0.3), usdcToStroops(0.7)],
      ],
    );
  });

  it("tracks one agent separately across multiple rounds", () => {
    const ledger = buildSpendingLedger(
      [
        {
          roundId: "2",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-r2",
          amountUsdc: 0.4,
        },
        {
          roundId: "1",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-r1",
          amountUsdc: 0.1,
        },
      ],
      {
        allowances: [
          { roundId: "1", agentId: "agent-alpha", maxAppraisalSpendUsdc: 0.5 },
          { roundId: "2", agentId: "agent-alpha", maxAppraisalSpendUsdc: 0.5 },
        ],
      },
    );

    assert.equal(ledger.entryCount, 2);
    assert.deepEqual(
      ledger.entries.map((e) => [e.roundId, e.confirmedSpentStroops, e.remainingAllowanceStroops]),
      [
        ["1", usdcToStroops(0.1), usdcToStroops(0.4)],
        ["2", usdcToStroops(0.4), usdcToStroops(0.1)],
      ],
    );
  });

  it("flags a payment exceeding the remaining allowance without losing exact bigint accounting", () => {
    const ledger = buildSpendingLedger(
      [
        {
          roundId: "9",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-1",
          amountUsdc: 0.6,
        },
        {
          roundId: "9",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-2",
          amountUsdc: 0.5,
        },
      ],
      {
        allowances: [
          { roundId: "9", agentId: "agent-alpha", maxAppraisalSpendUsdc: 1.0 },
        ],
      },
    );

    const entry = ledger.entries[0]!;
    assert.equal(entry.confirmedSpentStroops, usdcToStroops(1.1));
    assert.equal(entry.remainingAllowanceStroops, -usdcToStroops(0.1));
    assert.equal(entry.overAllowanceStroops, usdcToStroops(0.1));
    assert.ok(entry.discrepancies.some((d) => d.code === "ALLOWANCE_EXCEEDED"));
    assert.equal(ledger.hasDiscrepancies, true);

    const text = formatSpendingLedgerReport(ledger);
    assert.match(text, /ALLOWANCE_EXCEEDED/);
    assert.match(text, /remaining: -0\.10 USDC/);

    const json = JSON.parse(serializeSpendingLedger(ledger));
    assert.equal(json.entries[0].overAllowanceStroops, String(usdcToStroops(0.1)));
  });

  it("keeps conflicting txRefs out of confirmed spend regardless of record order", () => {
    const ledger = buildSpendingLedger(
      [
        {
          roundId: "3",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-conflict",
          amountUsdc: 0.2,
        },
        {
          roundId: "3",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-conflict",
          amountUsdc: 0.9,
        },
        {
          roundId: "3",
          agentId: "agent-alpha",
          status: "confirmed",
          txRef: "tx-good",
          amountUsdc: 0.1,
        },
      ],
      {
        allowances: [
          { roundId: "3", agentId: "agent-alpha", maxAppraisalSpendUsdc: 1.0 },
        ],
      },
    );

    const entry = ledger.entries[0]!;
    assert.equal(entry.confirmedCount, 1);
    assert.equal(entry.confirmedSpentStroops, usdcToStroops(0.1));
    assert.equal(entry.conflicting.count, 2);
    assert.ok(entry.discrepancies.some((d) => d.code === "CONFLICTING_TX_REF"));
  });

  it("redacts accidental Stellar secret seeds from identifiers in output", () => {
    const secret = Keypair.random().secret();
    const ledger = buildSpendingLedger([
      {
        roundId: "5",
        agentId: secret,
        status: "confirmed",
        txRef: "tx-ok",
        amountUsdc: 0.1,
        maxAppraisalSpendUsdc: 0.5,
      },
    ]);

    const serialized = serializeSpendingLedger(ledger);
    const report = formatSpendingLedgerReport(ledger);
    assert.doesNotMatch(serialized, new RegExp(secret));
    assert.doesNotMatch(report, new RegExp(secret));
    assert.match(report, /<redacted-secret>/);
    assert.ok(
      ledger.discrepancies.some((d) => d.code === "SECRET_IDENTIFIER_REDACTED"),
    );
  });
});
