// Copyright (c) 2026 Sub Rosa contributors
// Offline quote comparison — fixture-driven, no live x402 endpoint, no payment headers.
//
// Verifies each mismatch independently, simultaneous differences, and the expiry
// boundary, and demonstrates parity with the existing paid client
// (assertPaymentQuoteAllowed) on the same fixtures.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  AppraisalQuoteRefusalError,
  assertPaymentQuoteAllowed,
  comparePaymentQuote,
} from "./client.js";

const ASSET = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PAY_TO = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const NOW = 1_700_000_000;

const otherAsset = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const otherDestination = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const expected = {
  asset: ASSET,
  destination: PAY_TO,
  maxAmountStroops: 1_000_000n, // 0.10 USDC in stroops
  expiresAt: NOW + 60,
  nowSeconds: NOW,
};

/** Shape of a single 402 quote accepts entry, compatible with AcceptsEntry. */
type QuoteEntry = {
  asset?: string;
  payTo?: string;
  amount?: string;
  maxAmountRequired?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown> | null;
};

function base402(overrides: Partial<QuoteEntry> = {}): { accepts: QuoteEntry[] } {
  return {
    accepts: [
      {
        asset: ASSET,
        payTo: PAY_TO,
        amount: "0.10",
        maxTimeoutSeconds: 60,
        extra: {},
        ...overrides,
      },
    ],
  };
}

function assertThrowsCode(
  fixture: { accepts: QuoteEntry[] },
  fullExpected: typeof expected,
  code: AppraisalQuoteRefusalError["code"],
): void {
  assert.throws(
    () => assertPaymentQuoteAllowed(fixture, fullExpected),
    (e: unknown) =>
      e instanceof AppraisalQuoteRefusalError &&
      e.code === code &&
      typeof e.message === "string" &&
      e.message.length > 0,
    `expected assertPaymentQuoteAllowed to throw ${code}`,
  );
}

describe("comparePaymentQuote — independent mismatches", () => {
  test("matching quote reports ok", () => {
    const result = comparePaymentQuote(base402(), expected, NOW);
    assert.equal(result.ok, true);
    assert.deepEqual(result.mismatches, []);
    assert.doesNotThrow(() => assertPaymentQuoteAllowed(base402(), expected));
  });

  test("asset mismatch is reported", () => {
    const result = comparePaymentQuote(base402({ asset: otherAsset }), expected, NOW);
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, ["QUOTE_ASSET_MISMATCH"]);
    assertThrowsCode(base402({ asset: otherAsset }), expected, "QUOTE_ASSET_MISMATCH");
  });

  test("destination mismatch is reported", () => {
    const result = comparePaymentQuote(base402({ payTo: otherDestination }), expected, NOW);
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, ["QUOTE_DESTINATION_MISMATCH"]);
    assertThrowsCode(
      base402({ payTo: otherDestination }),
      expected,
      "QUOTE_DESTINATION_MISMATCH",
    );
  });

  test("price above the cap is reported", () => {
    // 0.25 USDC = 2_500_000 stroops > 1_000_000 stroop cap.
    const result = comparePaymentQuote(base402({ amount: "0.25" }), expected, NOW);
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, ["QUOTE_EXCEEDS_CAP"]);
    assertThrowsCode(base402({ amount: "0.25" }), expected, "QUOTE_EXCEEDS_CAP");
  });

  test("price exactly at the cap passes", () => {
    const result = comparePaymentQuote(base402({ amount: "0.10" }), expected, NOW);
    assert.equal(result.ok, true);
    assert.deepEqual(result.mismatches, []);
  });

  test("expired quote is reported", () => {
    const expired = { ...expected, expiresAt: NOW - 1 };
    const result = comparePaymentQuote(base402(), expired, NOW);
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, ["QUOTE_EXPIRED"]);
    assertThrowsCode(base402(), expired, "QUOTE_EXPIRED");
  });
});

describe("comparePaymentQuote — simultaneous differences", () => {
  test("reports every mismatch at once", () => {
    const result = comparePaymentQuote(
      base402({ asset: otherAsset, payTo: otherDestination, amount: "0.25" }),
      expected,
      NOW,
    );
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, [
      "QUOTE_ASSET_MISMATCH",
      "QUOTE_DESTINATION_MISMATCH",
      "QUOTE_EXCEEDS_CAP",
    ]);
    // The paid client fails closed on the first mismatch it encounters.
    assertThrowsCode(
      base402({ asset: otherAsset, payTo: otherDestination, amount: "0.25" }),
      expected,
      "QUOTE_ASSET_MISMATCH",
    );
  });
});

describe("comparePaymentQuote — expiry boundary", () => {
  test("expiresAt equal to now is still valid (not expired)", () => {
    const atBoundary = { ...expected, expiresAt: NOW };
    const result = comparePaymentQuote(base402(), atBoundary, NOW);
    assert.equal(result.ok, true);
    assert.deepEqual(result.mismatches, []);
  });

  test("expiresAt one second in the past is expired", () => {
    const expired = { ...expected, expiresAt: NOW - 1 };
    const result = comparePaymentQuote(base402(), expired, NOW);
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, ["QUOTE_EXPIRED"]);
    assertThrowsCode(base402(), expired, "QUOTE_EXPIRED");
  });

  test("zero maxTimeoutSeconds window is expired", () => {
    const result = comparePaymentQuote(base402({ maxTimeoutSeconds: 0 }), expected, NOW);
    assert.equal(result.ok, false);
    assert.ok(result.mismatches.includes("QUOTE_EXPIRED"));
    assertThrowsCode(base402({ maxTimeoutSeconds: 0 }), expected, "QUOTE_EXPIRED");
  });

  test("a missing asset or destination is invalid even without an expected value", () => {
    const capOnly = { maxAmountStroops: 1_000_000n, nowSeconds: NOW };
    for (const field of ["asset", "payTo"] as const) {
      const fixture = base402({ [field]: undefined });
      assert.deepEqual(comparePaymentQuote(fixture, capOnly, NOW).mismatches, ["QUOTE_INVALID"]);
      assert.throws(
        () => assertPaymentQuoteAllowed(fixture, capOnly),
        (e: unknown) => e instanceof AppraisalQuoteRefusalError && e.code === "QUOTE_INVALID",
      );
    }
  });

  test("a non-object accepts entry is invalid", () => {
    const fixture = { accepts: [null] } as unknown as { accepts: QuoteEntry[] };
    assert.deepEqual(comparePaymentQuote(fixture, expected, NOW).mismatches, ["QUOTE_INVALID"]);
  });

  test("an expiry that failed twice is reported once", () => {
    const result = comparePaymentQuote(
      base402({ extra: { expiresAt: NOW - 5 } }),
      { ...expected, expiresAt: NOW - 1 },
      NOW,
    );
    assert.deepEqual(result.mismatches, ["QUOTE_EXPIRED"]);
  });

  test("no accepts entry is invalid", () => {
    const result = comparePaymentQuote({ accepts: [] }, expected, NOW);
    assert.equal(result.ok, false);
    assert.deepEqual(result.mismatches, ["QUOTE_INVALID"]);
  });
});
