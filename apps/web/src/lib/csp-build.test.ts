// Copyright (c) 2026 Sub Rosa contributors
//
// Built-output check for the production CSP. Reading the helper directly cannot
// catch a missing meta tag, so this test runs Vite builds and inspects the
// emitted index.html with both default and custom endpoint configuration.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

import { browserDrandClient } from "./drand";
import {
  CONNECT_ORIGIN_KEYS,
  connectOrigins,
  resolveBrowserEndpoints,
} from "./csp";

const appRoot = fileURLToPath(new URL("../../", import.meta.url));

const CUSTOM_ENV: Record<string, string> = {
  VITE_RPC_URL: "https://rpc.example.test/v1",
  VITE_KEEPER_URL: "https://keeper.example.test/api",
  VITE_APPRAISAL_URL: "https://appraisal.example.test/v1",
  VITE_DRAND_URL: "https://drand.example.test",
  VITE_DASHBOARD_ENDPOINT: "https://dashboard.example.test/dash",
};

function withEndpointEnv<T>(
  env: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of CONNECT_ORIGIN_KEYS) {
    previous.set(key, process.env[key]);
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  return run().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function metaContent(html: string, httpEquiv: string): string {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = new Map(
      [...tag.matchAll(/([a-z-]+)="([^"]*)"/gi)].map((match) => [
        match[1].toLowerCase(),
        match[2],
      ]),
    );
    if (attrs.get("http-equiv")?.toLowerCase() === httpEquiv.toLowerCase()) {
      const content = attrs.get("content");
      assert.ok(content, `<meta http-equiv="${httpEquiv}"> must have content`);
      return decodeHtmlEntities(content);
    }
  }
  assert.fail(`built HTML is missing the ${httpEquiv} meta tag:\n${html}`);
}

function connectSrc(html: string): string[] {
  const content = metaContent(html, "Content-Security-Policy");
  const directive = content.match(/(?:^|;)\s*connect-src\s+([^;]+)/i)?.[1];
  assert.ok(directive, `CSP must contain connect-src, got: ${content}`);
  return directive.trim().split(/\s+/);
}

async function buildHtml(env: Record<string, string>): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), "sub-rosa-web-csp-"));
  try {
    await withEndpointEnv(env, () =>
      build({
        root: appRoot,
        configFile: join(appRoot, "vite.config.ts"),
        mode: "production",
        logLevel: "silent",
        build: { outDir, emptyOutDir: true },
      }),
    );
    return await readFile(join(outDir, "index.html"), "utf8");
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

test("default production build emits the default RPC and Drand CSP", async () => {
  const html = await buildHtml({});
  const actual = connectSrc(html);
  const expected = ["'self'", "https://soroban-testnet.stellar.org", "https://api.drand.sh"];

  assert.deepEqual(actual, expected);
  assert.equal(actual.filter((value) => value === "'self'").length, 1);
});

test("custom production build emits exactly the configured endpoint origins", async () => {
  const html = await buildHtml(CUSTOM_ENV);
  const actual = connectSrc(html);
  const expected = ["'self'", ...connectOrigins(CUSTOM_ENV)];

  assert.deepEqual(actual, expected);
  for (const origin of [
    "https://rpc.example.test",
    "https://keeper.example.test",
    "https://appraisal.example.test",
    "https://drand.example.test",
    "https://dashboard.example.test",
  ]) {
    assert.ok(actual.includes(origin), `CSP must include ${origin}`);
  }
  assert.ok(!actual.includes("https://soroban-testnet.stellar.org"));
  assert.ok(!actual.includes("https://api.drand.sh"));
});

test("the emitted CSP matches the URLs the browser clients resolve", () => {
  const endpoints = resolveBrowserEndpoints(CUSTOM_ENV);
  const actual = connectOrigins(CUSTOM_ENV);

  assert.equal(new URL(endpoints.rpcUrl).origin, "https://rpc.example.test");
  assert.equal(new URL(endpoints.dashboardUrl!).origin, "https://dashboard.example.test");
  assert.equal(new URL(endpoints.keeperUrl!).origin, "https://keeper.example.test");
  assert.equal(new URL(endpoints.appraisalUrl!).origin, "https://appraisal.example.test");

  // This is the client every browser timelock path uses, not a bare default.
  const drandUrl = browserDrandClient(CUSTOM_ENV).chain().baseUrl;
  assert.equal(new URL(drandUrl).origin, "https://drand.example.test");
  assert.deepEqual(actual, [
    "https://rpc.example.test",
    "https://keeper.example.test",
    "https://appraisal.example.test",
    "https://drand.example.test",
    "https://dashboard.example.test",
  ]);
});
