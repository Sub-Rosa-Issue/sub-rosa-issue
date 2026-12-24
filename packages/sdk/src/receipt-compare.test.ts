// Copyright (c) 2026 Sub Rosa contributors
// Offline receipt comparison tests (issue #711).

import { test } from "node:test";
import assert from "node:assert/strict";

import { StrKey } from "@stellar/stellar-sdk";
import { commitment } from "@sub-rosa/tlock";
import { expectedRoundEventSequence, ROUND_EVENT_PHASE_BY_NAME } from "@sub-rosa/round-bindings/event-snapshot";
import { networkFingerprint, type RoundReceipt } from "./receipt.js";
import { compareReceipts } from "./receipt-compare.js";

const TESTNET = "Test SDF Network ; September 2015";

function bidderAddress(seed: number): string {
  return StrKey.encodeEd25519PublicKey(Buffer.alloc(32, seed));
}

function makeReceipt(overrides: Partial<RoundReceipt> = {}): RoundReceipt {
  const bidder = bidderAddress(0x01);
  const value = 100n;
  const nonce = new Uint8Array(32).fill(0xaa);
  return {
    version: 1,
    network: TESTNET,
    networkFingerprint: networkFingerprint(TESTNET),
    contractId: StrKey.encodeContract(Buffer.alloc(32)),
    exportedAt: "2026-06-30T00:00:00.000Z",
    roundId: "1",
    itemRef: "ab84f41446646ddbea23656fda8f2e0c282deb2da09603618a71f9d2ff1d1d6d",
    revealRound: 5000000,
    clearingRule: "HighestBid",
    commitDeadline: "1728000",
    revealDeadline: "1731600",
    operator: bidderAddress(0x02),
    auditorPubkey: "deadbeef".repeat(24),
    bidders: [bidder],
    bids: {
      [bidder]: {
        commitment: Buffer.from(commitment(value, nonce)).toString("hex"),
        escrow: "1000",
        revealedValue: value.toString(),
        nonce: Buffer.from(nonce).toString("hex"),
        hashValid: true,
        valid: true,
        settled: true,
        evidence: { ciphertext: "abcd", auditorBlob: null },
      },
    },
    winner: bidder,
    winningValue: value.toString(),
    status: "Settled",
    events: expectedRoundEventSequence(1n).map(({ name }, i) => ({
      name,
      topics: ["symbol_short", "u64"] as const,
      roundId: "1",
      ledger: 100 + i,
      phase: ROUND_EVENT_PHASE_BY_NAME[name],
    })),
    ...overrides,
  };
}

test("timestamp-only variation is equivalent, reported as export metadata", () => {
  const left = makeReceipt();
  const right = makeReceipt({ exportedAt: "2026-07-01T12:00:00.000Z" });
  const result = compareReceipts(left, right);
  assert.equal(result.status, "equivalent");
  assert.deepEqual(result.materialChanges, []);
  assert.deepEqual(result.metadataChanges, [
    {
      category: "export-metadata",
      path: "exportedAt",
      left: "2026-06-30T00:00:00.000Z",
      right: "2026-07-01T12:00:00.000Z",
    },
  ]);
  assert.deepEqual(result.rejections, []);
});

test("identical receipts are equivalent with no changes at all", () => {
  const result = compareReceipts(makeReceipt(), makeReceipt());
  assert.equal(result.status, "equivalent");
  assert.deepEqual(result.metadataChanges, []);
  assert.deepEqual(result.materialChanges, []);
});

test("material outcome and event changes are changed, in stable order", () => {
  const left = makeReceipt();
  const right = makeReceipt({ winningValue: "90" });
  right.events = right.events.map((event, i) =>
    i === 0 ? { ...event, ledger: event.ledger + 5 } : event,
  );
  const result = compareReceipts(left, right);
  assert.equal(result.status, "changed");
  assert.deepEqual(
    result.materialChanges.map((c) => `${c.category}:${c.path}`),
    ["event-order:events[0].ledger", "outcome:winningValue"],
  );
  // Re-running yields byte-identical ordering.
  assert.deepEqual(compareReceipts(left, right), result);
});

test("participant membership change is material and categorised", () => {
  const left = makeReceipt();
  const extra = bidderAddress(0x03);
  const extraNonce = new Uint8Array(32).fill(0xbb);
  const right = makeReceipt();
  right.bidders = [...right.bidders, extra];
  right.bids = {
    ...right.bids,
    [extra]: {
      commitment: Buffer.from(commitment(50n, extraNonce)).toString("hex"),
      escrow: "500",
      revealedValue: "50",
      nonce: Buffer.from(extraNonce).toString("hex"),
      hashValid: true,
      valid: true,
      settled: true,
      evidence: { ciphertext: null, auditorBlob: null },
    },
  };
  const result = compareReceipts(left, right);
  assert.equal(result.status, "changed");
  assert.deepEqual(result.materialChanges, [
    {
      category: "participant-membership",
      path: `bidders.${extra}`,
      left: null,
      right: extra,
    },
  ]);
});

test("an invalid receipt is rejected before any diff", () => {
  const left = makeReceipt();
  const right = makeReceipt();
  const bidder = right.bidders[0]!;
  right.bids[bidder]!.commitment = "0".repeat(64);
  const result = compareReceipts(left, right);
  assert.equal(result.status, "rejected");
  assert.deepEqual(result.materialChanges, []);
  assert.ok(
    result.rejections.some((r) => r.side === "right" && r.code === "commitment_mismatch"),
  );
});

test("a different round is rejected as an identity mismatch", () => {
  const left = makeReceipt();
  const right = makeReceipt({ roundId: "2" });
  right.events = right.events.map((event) => ({ ...event, roundId: "2" }));
  const result = compareReceipts(left, right);
  assert.equal(result.status, "rejected");
  assert.equal(result.identity.roundId, null);
  assert.ok(
    result.rejections.some((r) => r.side === "identity" && r.path === "roundId"),
  );
});

test("different network and contract are rejected as identity mismatches", () => {
  const otherNetwork = "Other Network ; January 2030";
  const right = makeReceipt({
    network: otherNetwork,
    networkFingerprint: networkFingerprint(otherNetwork),
    contractId: StrKey.encodeContract(Buffer.alloc(32, 0x07)),
  });
  const result = compareReceipts(makeReceipt(), right);
  assert.equal(result.status, "rejected");
  assert.deepEqual(
    result.rejections.map((r) => r.path).sort(),
    ["contractId", "network"],
  );
});

test("nonce and sealed payload changes are reported redacted, never printed", () => {
  const left = makeReceipt();
  const right = makeReceipt();
  const bidder = right.bidders[0]!;
  // A different nonce that still binds would need a different commitment;
  // instead drop the reveal evidence, which stays valid (nonce null with a
  // revealed value is the contract-verified path).
  right.bids[bidder]!.nonce = null;
  right.bids[bidder]!.evidence = { ciphertext: "1234", auditorBlob: "5678" };
  const result = compareReceipts(left, right);
  assert.equal(result.status, "changed");
  const serialised = JSON.stringify(result);
  assert.ok(!serialised.includes(left.bids[bidder]!.nonce!), "nonce must not appear");
  assert.ok(!serialised.includes("abcd"), "ciphertext must not appear");
  assert.ok(!serialised.includes("1234"), "ciphertext must not appear");
  assert.ok(!serialised.includes("5678"), "auditor blob must not appear");
  const sensitive = result.materialChanges.filter((c) =>
    /nonce|ciphertext|auditorBlob/.test(c.path),
  );
  assert.equal(sensitive.length, 3);
  for (const change of sensitive) {
    for (const value of [change.left, change.right]) {
      assert.ok(value === null || value === "[redacted]", `${change.path}: ${value}`);
    }
  }
});
