// Copyright (c) 2026 Sub Rosa contributors
// Tests for the validating Drand HTTP client: pinned chain verification
// parameters and the fixed, non-echoing media-type error.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { defaultChainOptions, type Chain, type ChainOptions } from "drand-client";

import {
  validateContentType,
  ValidatingHttpChainClient,
  createValidatingQuicknetClient,
  DrandMediaTypeError,
  UNEXPECTED_MEDIA_TYPE_ERROR,
  QUICKNET_CHAIN_VERIFICATION,
} from "./http-client.js";
import { QUICKNET_FIXTURE, QUICKNET_HASH } from "./quicknet.js";

const FIXED_MEDIA_TYPE_ERROR = "Unexpected Drand response content type";

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** Run `fn` against a throwaway loopback HTTP server. */
async function withServer(
  handler: RequestHandler,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function fakeChain(baseUrl: string): Chain {
  return { baseUrl, info: async () => ({}) } as unknown as Chain;
}

// ── validateContentType unit tests ────────────────────────────────────────

test("validateContentType accepts application/json", () => {
  assert.doesNotThrow(() => validateContentType("application/json"));
});

test("validateContentType accepts application/json with charset", () => {
  assert.doesNotThrow(() => validateContentType("application/json; charset=utf-8"));
  assert.doesNotThrow(() => validateContentType("application/json;charset=utf-8"));
  assert.doesNotThrow(() => validateContentType("APPLICATION/JSON; CHARSET=UTF-8"));
});

test("validateContentType rejects non-JSON types with a fixed error", () => {
  for (const contentType of ["text/html", "text/plain", "application/xml"]) {
    assert.throws(
      () => validateContentType(contentType),
      (error: unknown) => {
        assert.ok(error instanceof DrandMediaTypeError);
        assert.equal(error.message, FIXED_MEDIA_TYPE_ERROR);
        assert.equal(error.code, "DRAND_UNEXPECTED_MEDIA_TYPE");
        assert.ok(!error.message.includes(contentType), "must not echo content type");
        return true;
      },
    );
  }
});

test("validateContentType rejects missing or empty content types with the same fixed error", () => {
  for (const contentType of [null, ""]) {
    assert.throws(
      () => validateContentType(contentType),
      (error: unknown) => {
        assert.ok(error instanceof DrandMediaTypeError);
        assert.equal(error.message, UNEXPECTED_MEDIA_TYPE_ERROR);
        return true;
      },
    );
  }
});

// ── Pinned chain verification parameters ──────────────────────────────────

test("pinned quicknet verification matches the frozen quicknet fixture", () => {
  assert.equal(QUICKNET_CHAIN_VERIFICATION.chainHash, QUICKNET_HASH);
  assert.equal(QUICKNET_CHAIN_VERIFICATION.publicKey, QUICKNET_FIXTURE.public_key);
  assert.match(QUICKNET_CHAIN_VERIFICATION.chainHash, /^[0-9a-f]{64}$/);
});

test("createValidatingQuicknetClient retains the pinned chain verification parameters", () => {
  const client = createValidatingQuicknetClient();
  assert.ok(client instanceof ValidatingHttpChainClient);

  const params = client.options.chainVerificationParams;
  assert.ok(params, "pinned chain verification parameters must be present");
  assert.equal(params.chainHash, QUICKNET_CHAIN_VERIFICATION.chainHash);
  assert.equal(params.publicKey, QUICKNET_CHAIN_VERIFICATION.publicKey);
});

test("createValidatingQuicknetClient keeps pinned params when other options are passed", () => {
  const options: ChainOptions = { disableBeaconVerification: false, noCache: true };
  const client = createValidatingQuicknetClient(options);
  assert.ok(client instanceof ValidatingHttpChainClient);

  assert.equal(client.options.chainVerificationParams?.chainHash, QUICKNET_CHAIN_VERIFICATION.chainHash);
  assert.equal(client.options.noCache, true);
});

test("createValidatingQuicknetClient honors an explicit verification override", () => {
  const override = { chainHash: "a".repeat(64), publicKey: "b".repeat(96) };
  const client = createValidatingQuicknetClient({
    ...defaultChainOptions,
    chainVerificationParams: override,
  });
  assert.ok(client instanceof ValidatingHttpChainClient);
  assert.deepEqual(client.options.chainVerificationParams, override);
});

test("createValidatingQuicknetClient returns a ChainClient", () => {
  const client = createValidatingQuicknetClient();
  assert.ok(typeof client.get === "function");
  assert.ok(typeof client.latest === "function");
  assert.ok(typeof client.chain === "function");
});

// ── Integration against a loopback server ─────────────────────────────────

test("ValidatingHttpChainClient rejects a non-JSON response without leaking URL, headers, or body", async () => {
  const secretHeaderValue = "SECRET_HEADER_VALUE_123";
  const secretBody = "SECRET_BODY_SENTINEL_456";
  const secretProfile = "SECRET_PROFILE_789";

  await withServer(
    (_req, res) => {
      res.setHeader("Content-Type", `text/html; profile=${secretProfile}`);
      res.setHeader("x-secret-token", secretHeaderValue);
      res.end(`<html><body>${secretBody}</body></html>`);
    },
    async (baseUrl) => {
      const client = new ValidatingHttpChainClient(fakeChain(baseUrl), defaultChainOptions);

      await assert.rejects(
        () => client.get(1),
        (error: unknown) => {
          assert.ok(error instanceof DrandMediaTypeError);
          assert.equal(error.message, FIXED_MEDIA_TYPE_ERROR);
          assert.equal(error.code, "DRAND_UNEXPECTED_MEDIA_TYPE");
          assert.ok(!error.message.includes(baseUrl), "must not echo the request URL");
          assert.ok(!error.message.includes("text/html"), "must not echo the content type");
          assert.ok(!error.message.includes(secretHeaderValue), "must not echo response headers");
          assert.ok(!error.message.includes(secretBody), "must not echo the response body");
          assert.ok(!error.message.includes(secretProfile), "must not echo the content type parameters");
          return true;
        },
      );
    },
  );
});

test("ValidatingHttpChainClient parses an application/json beacon", async () => {
  const beacon = { round: 1, randomness: "aa", signature: "bb" };
  await withServer(
    (_req, res) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(beacon));
    },
    async (baseUrl) => {
      const client = new ValidatingHttpChainClient(fakeChain(baseUrl), defaultChainOptions);
      const received = await client.get(1);
      assert.deepEqual(received, beacon);
    },
  );
});

test("ValidatingHttpChainClient does not echo the request URL on an HTTP error", async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 500;
      res.end("boom");
    },
    async (baseUrl) => {
      const client = new ValidatingHttpChainClient(fakeChain(baseUrl), defaultChainOptions);
      await assert.rejects(
        () => client.get(7),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message.includes(baseUrl), false, "must not echo the request URL");
          assert.match(error.message, /500/);
          return true;
        },
      );
    },
  );
});
