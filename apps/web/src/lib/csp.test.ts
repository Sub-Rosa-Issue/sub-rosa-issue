// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  connectOrigins,
  productionConnectSrc,
  resolveBrowserEndpoints,
} from "./csp";

test("default endpoints resolve to the public RPC and Drand origins", () => {
  assert.deepEqual(resolveBrowserEndpoints({}), {
    rpcUrl: "https://soroban-testnet.stellar.org",
    drandUrl: "https://api.drand.sh",
    keeperUrl: undefined,
    appraisalUrl: undefined,
    dashboardUrl: undefined,
  });
  assert.equal(
    productionConnectSrc({}),
    "'self' https://soroban-testnet.stellar.org https://api.drand.sh",
  );
});

test("optional endpoints add origin-only entries when configured", () => {
  const env = {
    VITE_RPC_URL: "https://rpc.example.com/v1/",
    VITE_KEEPER_URL: "https://keeper.example.com/api",
    VITE_APPRAISAL_URL: "https://appraisal.example.com/v1",
    VITE_DRAND_URL: "https://drand.example.com/",
    VITE_DASHBOARD_ENDPOINT: "https://dashboard.example.com/data",
  };

  assert.deepEqual(connectOrigins(env), [
    "https://rpc.example.com",
    "https://keeper.example.com",
    "https://appraisal.example.com",
    "https://drand.example.com",
    "https://dashboard.example.com",
  ]);
  assert.equal(
    productionConnectSrc(env),
    "'self' https://rpc.example.com https://keeper.example.com " +
      "https://appraisal.example.com https://drand.example.com https://dashboard.example.com",
  );
});

test("duplicate origins are emitted once", () => {
  const origins = connectOrigins({
    VITE_RPC_URL: "https://example.com/rpc",
    VITE_KEEPER_URL: "https://example.com/keeper",
  });
  assert.deepEqual(origins, ["https://example.com", "https://api.drand.sh"]);
});

test("blank optional values fall back to defaults or stay disabled", () => {
  assert.equal(
    productionConnectSrc({
      VITE_RPC_URL: "   ",
      VITE_DASHBOARD_ENDPOINT: " ",
    }),
    "'self' https://soroban-testnet.stellar.org https://api.drand.sh",
  );
});

test("invalid endpoint values fail the production policy", () => {
  for (const [key, value, message] of [
    ["VITE_RPC_URL", "not-a-url", /valid absolute HTTP\(S\) URL/],
    ["VITE_RPC_URL", "ftp://rpc.example.com", /http:\/\/ or https:\/\//],
    ["VITE_KEEPER_URL", "https://user:pass@keeper.example.com", /credentials/],
    ["VITE_APPRAISAL_URL", "https://*.example.com", /wildcard/],
    ["VITE_DRAND_URL", "https://*.drand.example.com", /wildcard/],
    ["VITE_DASHBOARD_ENDPOINT", "https://user@dashboard.example.com", /credentials/],
  ] as const) {
    assert.throws(
      () => productionConnectSrc({ [key]: value }),
      message,
      `${key}=${value}`,
    );
  }
});
