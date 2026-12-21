import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { x402HTTPClient } from "@x402/core/client";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, test } from "node:test";
import { RequestTimeoutError } from "@sub-rosa/time";

import { createPaidFetch, X402PaymentError, AppraisalResponseParseError, MAX_PAYMENT_ERROR_DIAGNOSTIC_LENGTH, sanitizePaymentErrorDiagnostic } from "./client.js";

const TEST_SECRET = Keypair.random().secret();
const VALID_402_BODY = {
  x402Version: 2,
  resource: "https://example.com/appraise",
  accepts: [
    {
      scheme: "exact",
      network: "stellar:testnet",
      payTo: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      price: "0.10",
      asset: "USDC",
      maxTimeoutSeconds: 60,
      extra: {},
    },
  ],
  error: "Payment required",
  metadata: {},
};

const VALID_402_BODY_HASH = createHash("sha256").update(JSON.stringify(VALID_402_BODY)).digest("hex");

function buildResponse(status: number, body: string | undefined, headers?: Record<string, string>) {
  const headersMap = new Headers(headers ?? {});
  return new Response(body ?? "", {
    status,
    headers: headersMap,
  });
}

describe("createPaidFetch response parsing", () => {
  test("pays an exact challenge that matches the request", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET });
    const originalFetch = globalThis.fetch;
    const originalGetPaymentRequiredResponse = x402HTTPClient.prototype.getPaymentRequiredResponse;
    const originalCreatePaymentPayload = x402HTTPClient.prototype.createPaymentPayload;
    const originalEncodePaymentSignatureHeader =
      x402HTTPClient.prototype.encodePaymentSignatureHeader;
    const originalGetPaymentSettleResponse = x402HTTPClient.prototype.getPaymentSettleResponse;

    x402HTTPClient.prototype.getPaymentRequiredResponse = () => VALID_402_BODY as never;
    x402HTTPClient.prototype.createPaymentPayload = async () => ({
      x402Version: 2,
      payload: "stub-payload",
      resource: "https://example.com/appraise",
      accepted: VALID_402_BODY.accepts[0],
      extensions: {},
    }) as never;
    x402HTTPClient.prototype.encodePaymentSignatureHeader = () => ({
      "X-PAYMENT": "stub-signature",
    });
    x402HTTPClient.prototype.getPaymentSettleResponse = () => ({
      transaction: "stub-tx",
      network: "stellar:testnet",
      payer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    }) as never;

    let calls = 0;
    globalThis.fetch = async (_url, _init) => {
      calls += 1;
      if (calls === 1) {
        return buildResponse(402, JSON.stringify(VALID_402_BODY), {
          "x402-version": "2",
          "x402-payment-required": "1",
        });
      }
      if (calls === 2) {
        return buildResponse(200, JSON.stringify({ ok: true }));
      }
      throw new Error("unexpected extra fetch call");
    };

    try {
      const response = await paidFetch(
        "https://example.com/appraise",
        {},
        {
          expectedQuote: {
            asset: VALID_402_BODY.accepts[0].asset,
            amount: 1_000_000n,
            destination: VALID_402_BODY.accepts[0].payTo,
            expiresAt: 4_102_444_800,
          },
          nowSeconds: () => 1_700_000_000,
        },
      );
      assert.equal(response.status, 200);
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
      x402HTTPClient.prototype.getPaymentRequiredResponse = originalGetPaymentRequiredResponse;
      x402HTTPClient.prototype.createPaymentPayload = originalCreatePaymentPayload;
      x402HTTPClient.prototype.encodePaymentSignatureHeader = originalEncodePaymentSignatureHeader;
      x402HTTPClient.prototype.getPaymentSettleResponse = originalGetPaymentSettleResponse;
    }
  });

  test("does not pay when the challenge amount differs from the request", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET });
    const originalFetch = globalThis.fetch;
    const originalGetPaymentRequiredResponse = x402HTTPClient.prototype.getPaymentRequiredResponse;
    const originalCreatePaymentPayload = x402HTTPClient.prototype.createPaymentPayload;

    const mismatchedBody = {
      ...VALID_402_BODY,
      accepts: [{ ...VALID_402_BODY.accepts[0], price: "9.99" }],
    };
    x402HTTPClient.prototype.getPaymentRequiredResponse = () => mismatchedBody as never;
    let createPaymentPayloadCalls = 0;
    x402HTTPClient.prototype.createPaymentPayload = async () => {
      createPaymentPayloadCalls += 1;
      return {
        x402Version: 2,
        payload: "stub-payload",
        resource: "https://example.com/appraise",
        accepted: mismatchedBody.accepts[0],
        extensions: {},
      } as never;
    };

    globalThis.fetch = async () =>
      buildResponse(402, JSON.stringify(mismatchedBody), {
        "x402-version": "2",
        "x402-payment-required": "1",
      });

    try {
      await assert.rejects(
        () =>
          paidFetch(
            "https://example.com/appraise",
            {},
            {
              expectedQuote: {
                asset: VALID_402_BODY.accepts[0].asset,
                amount: 1_000_000n,
                destination: VALID_402_BODY.accepts[0].payTo,
                expiresAt: 4_102_444_800,
              },
              nowSeconds: () => 1_700_000_000,
            },
          ),
        (err: unknown) => {
          assert.ok(err instanceof X402PaymentError);
          assert.doesNotMatch(err.message, /9\.99|stub-payload|raw/i);
          return true;
        },
      );
      assert.equal(createPaymentPayloadCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      x402HTTPClient.prototype.getPaymentRequiredResponse = originalGetPaymentRequiredResponse;
      x402HTTPClient.prototype.createPaymentPayload = originalCreatePaymentPayload;
    }
  });

  test("does not pay an expired challenge", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET });
    const originalFetch = globalThis.fetch;
    const originalGetPaymentRequiredResponse = x402HTTPClient.prototype.getPaymentRequiredResponse;
    const originalCreatePaymentPayload = x402HTTPClient.prototype.createPaymentPayload;

    const expiredBody = {
      ...VALID_402_BODY,
      accepts: [{ ...VALID_402_BODY.accepts[0], maxTimeoutSeconds: 0 }],
    };
    x402HTTPClient.prototype.getPaymentRequiredResponse = () => expiredBody as never;
    let createPaymentPayloadCalls = 0;
    x402HTTPClient.prototype.createPaymentPayload = async () => {
      createPaymentPayloadCalls += 1;
      return {
        x402Version: 2,
        payload: "stub-payload",
        resource: "https://example.com/appraise",
        accepted: expiredBody.accepts[0],
        extensions: {},
      } as never;
    };

    globalThis.fetch = async () =>
      buildResponse(402, JSON.stringify(expiredBody), {
        "x402-version": "2",
        "x402-payment-required": "1",
      });

    try {
      await assert.rejects(
        () =>
          paidFetch(
            "https://example.com/appraise",
            {},
            {
              expectedQuote: {
                asset: VALID_402_BODY.accepts[0].asset,
                amount: 1_000_000n,
                destination: VALID_402_BODY.accepts[0].payTo,
                expiresAt: 4_102_444_800,
              },
              nowSeconds: () => 1_700_000_000,
            },
          ),
        (err: unknown) => {
          assert.ok(err instanceof X402PaymentError);
          assert.doesNotMatch(err.message, /stub-payload|raw/i);
          return true;
        },
      );
      assert.equal(createPaymentPayloadCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      x402HTTPClient.prototype.getPaymentRequiredResponse = originalGetPaymentRequiredResponse;
      x402HTTPClient.prototype.createPaymentPayload = originalCreatePaymentPayload;
    }
  });

  test("bounds diagnostics and redacts credential fields", () => {
    const diagnostic = sanitizePaymentErrorDiagnostic(JSON.stringify({ token: "secret", detail: "x".repeat(1000) }));
    assert.ok(diagnostic.length <= MAX_PAYMENT_ERROR_DIAGNOSTIC_LENGTH);
    assert.doesNotMatch(diagnostic, /secret/);
  });
  test("throws a typed parse error for an unpaid empty response body", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => buildResponse(200, "");

    try {
      await assert.rejects(
        () => paidFetch("https://example.com/appraise"),
        (err: unknown) => {
          assert.ok(err instanceof AppraisalResponseParseError);
          assert.equal(err.status, 200);
          assert.equal(err.name, "AppraisalResponseParseError");
          assert.match(err.message, /invalid JSON body/i);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("throws a typed parse error for a paid non-JSON response body without exposing raw content", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET });
    const originalFetch = globalThis.fetch;
    const originalGetPaymentRequiredResponse = x402HTTPClient.prototype.getPaymentRequiredResponse;
    const originalCreatePaymentPayload = x402HTTPClient.prototype.createPaymentPayload;
    const originalEncodePaymentSignatureHeader =
      x402HTTPClient.prototype.encodePaymentSignatureHeader;
    const originalGetPaymentSettleResponse = x402HTTPClient.prototype.getPaymentSettleResponse;

    x402HTTPClient.prototype.getPaymentRequiredResponse = () => VALID_402_BODY as never;
    x402HTTPClient.prototype.createPaymentPayload = async () => ({
      x402Version: 2,
      payload: "stub-payload",
      resource: "https://example.com/appraise",
      accepted: VALID_402_BODY.accepts[0],
      extensions: {},
    }) as never;
    x402HTTPClient.prototype.encodePaymentSignatureHeader = () => ({
      "X-PAYMENT": "stub-signature",
    });
    x402HTTPClient.prototype.getPaymentSettleResponse = () => ({
      transaction: "stub-tx",
      network: "stellar:testnet",
      payer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    }) as never;

    let calls = 0;
    globalThis.fetch = async (_url, _init) => {
      calls += 1;
      if (calls === 1) {
        return buildResponse(402, JSON.stringify(VALID_402_BODY), {
          "x402-version": "2",
          "x402-payment-required": "1",
        });
      }
      if (calls === 2) {
        return buildResponse(200, "not-json");
      }
      throw new Error("unexpected extra fetch call");
    };

    try {
      await assert.rejects(
        () => paidFetch("https://example.com/appraise"),
        (err: unknown) => {
          assert.ok(err instanceof AppraisalResponseParseError);
          assert.equal(err.status, 200);
          assert.equal(err.name, "AppraisalResponseParseError");
          assert.doesNotMatch(err.message, /not-json|raw|payload/i);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
      x402HTTPClient.prototype.getPaymentRequiredResponse = originalGetPaymentRequiredResponse;
      x402HTTPClient.prototype.createPaymentPayload = originalCreatePaymentPayload;
      x402HTTPClient.prototype.encodePaymentSignatureHeader = originalEncodePaymentSignatureHeader;
      x402HTTPClient.prototype.getPaymentSettleResponse = originalGetPaymentSettleResponse;
    }
  });

  test("preserves x402 payment errors for non-JSON 402 responses", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET });
    const originalFetch = globalThis.fetch;
    const originalGetPaymentRequiredResponse = x402HTTPClient.prototype.getPaymentRequiredResponse;
    x402HTTPClient.prototype.getPaymentRequiredResponse = () => {
      throw new Error("invalid x402 payment required response");
    };

    globalThis.fetch = async () => buildResponse(402, "not-json");

    try {
      await assert.rejects(
        () => paidFetch("https://example.com/appraise"),
        (err: unknown) => {
          assert.ok(err instanceof X402PaymentError);
          assert.match(err.message, /payment|402/i);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
      x402HTTPClient.prototype.getPaymentRequiredResponse = originalGetPaymentRequiredResponse;
    }
  });
});

describe("createPaidFetch request timeout", () => {
  test("a hung probe request fails with RequestTimeoutError instead of hanging", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET, requestTimeoutMs: 100 });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    try {
      await assert.rejects(
        paidFetch("https://example.com/appraise", { method: "POST", body: "{}" }),
        (error: unknown) =>
          error instanceof RequestTimeoutError && error.timeoutMs === 100,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a response whose body stalls after the headers fails with RequestTimeoutError", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET, requestTimeoutMs: 100 });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        }),
        { status: 200 },
      );
    try {
      await assert.rejects(
        paidFetch("https://example.com/appraise", { method: "POST", body: "{}" }),
        (error: unknown) => error instanceof RequestTimeoutError && error.timeoutMs === 100,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a caller abort while the body is being read surfaces the caller's reason", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET, requestTimeoutMs: 5_000 });
    const originalFetch = globalThis.fetch;
    const reason = new Error("caller gave up");
    const caller = new AbortController();
    globalThis.fetch = async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        }),
        { status: 200 },
      );
    try {
      const pending = paidFetch("https://example.com/appraise", {
        method: "POST",
        body: "{}",
        signal: caller.signal,
      });
      setTimeout(() => caller.abort(reason), 20);
      await assert.rejects(pending, (error: unknown) => error === reason);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects an invalid requestTimeoutMs rather than disabling the bound", async () => {
    const paidFetch = createPaidFetch({ secret: TEST_SECRET, requestTimeoutMs: 0 });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => buildResponse(200, "{}");
    try {
      await assert.rejects(paidFetch("https://example.com/appraise", { method: "POST", body: "{}" }), RangeError);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
