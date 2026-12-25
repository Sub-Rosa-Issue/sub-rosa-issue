// Copyright (c) 2026 Sub Rosa contributors
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeTime } from "@sub-rosa/time";

import * as fs from "node:fs";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";

import { KeeperQueue } from "./queue.js";
import { createStatusHandler, createStatusServer } from "./status-server.js";
import type { BuildStatusSource } from "./status.js";
import { KeeperStore, type WatchedRound } from "./store.js";

async function get(
  server: http.Server,
  path: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    if (!addr || typeof addr === "object" === false) {
      reject(new Error("server not listening"));
      return;
    }
    const port = addr.port;
    http
      .get(`http://127.0.0.1:${port}${path}`, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          let parsed: unknown = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            /* leave as empty */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      })
      .on("error", reject);
  });
}

function makeSource(overrides: Partial<BuildStatusSource> = {}): BuildStatusSource {
  const now = createFakeTime(1_700_000_000_000).clock.nowSeconds();
  const fullRound = (extra: Partial<import("@sub-rosa/sdk").Round> = {}): import("@sub-rosa/sdk").Round =>
    ({
      status: { tag: "Open" as const },
      reveal_round: BigInt(1_000_000),
      commit_deadline: BigInt(now + 3600),
      reveal_deadline: BigInt(now + 7200),
      bidders: ["GAAA", "GBBB"],
      winner: null,
      winning_bid: 0n,
      clearing_rule: { tag: "HighestBid" as const },
      auditor_pubkey: Buffer.from("aa"),
      item_ref: Buffer.from("bb".repeat(32), "hex"),
      operator: "GOPERATOR",
      ...extra,
    } as import("@sub-rosa/sdk").Round);
  const fullState = (): import("@sub-rosa/sdk").BidState =>
    ({
      commitment: Buffer.from("00"),
      escrow: 0n,
      revealed_nonce: undefined,
      revealed_value: undefined,
      settled: false,
      valid: false,
    } as import("@sub-rosa/sdk").BidState);
  return {
    reader: {
      getRound: async () => fullRound(),
      getBidState: async () => fullState(),
    },
    drand: {
      chain: () => ({
        info: async () => ({ genesis_time: 1000, period: 3 }),
      }),
    } as never,
    storeRounds: () => [
      { roundId: "1", lastStatus: "Open", retryCount: 0 } as WatchedRound,
    ],
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB",
    network: "Test SDF Network ; September 2015",
    ...overrides,
  };
}

async function invokeHandler(
  source: BuildStatusSource,
  path: string,
  method = "GET",
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const handler = createStatusHandler(source);
  const req = Object.assign(Readable.from([]), {
    method,
    url: path,
    headers: { host: "localhost" },
  });
  return new Promise((resolve) => {
    const response = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      writeHead(status: number, headers: Record<string, string>) {
        this.statusCode = status;
        this.headers = headers;
      },
      end(payload: string) {
        resolve({
          status: this.statusCode,
          headers: this.headers,
          body: JSON.parse(payload),
        });
      },
    };
    handler(req as http.IncomingMessage, response as unknown as http.ServerResponse);
  });
}

async function withServer(
  source: BuildStatusSource,
  fn: (server: http.Server) => Promise<void>,
) {
  const server = createStatusServer({
    host: "127.0.0.1",
    port: 0,
    ...source,
  });

  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    await fn(server);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("GET / returns service info", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/");
    assert.equal(res.status, 200);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.service, "sub-rosa-keeper-status");
    assert.ok(Array.isArray(body.endpoints));
    assert.ok((body.endpoints as string[]).includes("GET /status/backlog"));
  });
});

test("GET /status returns a full status response", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/status");
    assert.equal(res.status, 200);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.contractId, "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB");
    assert.ok(Array.isArray(body.rounds));
    assert.ok(body.health);
    const rounds = body.rounds as Array<Record<string, unknown>>;
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0].roundId, "1");
    assert.equal(rounds[0].status, "Open");
  });
});

test("status handler reads the live checkpoint and disables caching", async () => {
  let cursor = 4;
  const source = makeSource({
    storeRounds: () => [{
      roundId: "1",
      lastStatus: "Open",
      retryCount: 0,
      phase: "awaiting-drand",
      cursor,
      lastHash: "hash-abc",
    }],
  });

  const first = await invokeHandler(source, "/status");
  cursor = 5;
  const second = await invokeHandler(source, "/status");

  assert.equal(first.headers["cache-control"], "no-store");
  assert.equal((first.body as { rounds: Array<Record<string, unknown>> }).rounds[0].cursor, 4);
  assert.equal((second.body as { rounds: Array<Record<string, unknown>> }).rounds[0].cursor, 5);
  assert.equal((second.body as { rounds: Array<Record<string, unknown>> }).rounds[0].roundId, "1");
  assert.equal((second.body as { rounds: Array<Record<string, unknown>> }).rounds[0].phase, "awaiting-drand");
  assert.equal((second.body as { rounds: Array<Record<string, unknown>> }).rounds[0].lastHash, "hash-abc");
});

test("status handler does not expose upstream error details", async () => {
  const secretRpc = "https://user:password@rpc.example.internal/?api_key=secret-token";
  const res = await invokeHandler(makeSource({
    drand: {
      chain: () => ({
        info: async () => { throw new Error(`upstream failed at ${secretRpc}`); },
      }),
    } as never,
  }), "/healthz");

  assert.equal(res.status, 503);
  assert.doesNotMatch(JSON.stringify(res.body), /rpc\.example\.internal|password|secret-token/);
});

test("GET /status/rounds/:id returns a single round", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/status/rounds/1");
    assert.equal(res.status, 200);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.roundId, "1");
    assert.equal(body.status, "Open");
  });
});

test("GET /status/rounds/:id returns 404 for an untracked round", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/status/rounds/999");
    assert.equal(res.status, 404);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.error, "round not tracked");
    assert.ok(Array.isArray(body.roundIds));
  });
});

test("GET /status/rounds/:id returns 404 for a non-numeric id (route does not match)", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/status/rounds/not-a-number");
    assert.equal(res.status, 404);
  });
});

test("GET /status/backlog tracks scoped queue transitions with zero RPC calls", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sub-rosa-backlog-"));
  const storePath = path.join(tempDir, "keeper-store.json");
  const contractId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB";
  const network = "Test SDF Network ; September 2015";
  const unrelatedContract = "CDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDEEEEEE";
  const unrelatedNetwork = "Public Global Stellar Network ; September 2015";
  const fakeTime = createFakeTime(1_700_000_000_000);
  let rpcCalls = 0;
  let drandCalls = 0;

  const store = new KeeperStore(storePath);
  const queue = new KeeperQueue(store, { contractId, network });
  const server = createStatusServer({
    host: "127.0.0.1",
    port: 0,
    contractId,
    network,
    reader: {
      getRound: async () => {
        rpcCalls += 1;
        throw new Error("RPC must not be called by the backlog endpoint");
      },
      getBidState: async () => {
        rpcCalls += 1;
        throw new Error("RPC must not be called by the backlog endpoint");
      },
    },
    drand: {
      chain: () => ({
        info: async () => {
          drandCalls += 1;
          throw new Error("Drand must not be called by the backlog endpoint");
        },
      }),
    } as never,
    store,
    queue,
    time: fakeTime,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));

  try {
    const empty = await get(server, "/status/backlog");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, {
      available: true,
      counts: { queued: 0, inFlight: 0, terminal: 0 },
      retryBuckets: { "0": 0, "1": 0, "2-3": 0, "4-7": 0, "8+": 0 },
      collectedAt: fakeTime.clock.toISOString(),
    });

    // Store membership alone does not put a round on the live queue.
    store.addRound("15", { contractId, network, lastStatus: "Open", retryCount: 5 });
    queue.enqueue("10", { contractId, network, lastStatus: "Open" });
    queue.enqueue("11", { contractId, network, lastStatus: "Open" });
    // Rounds from another contract or network stay in the fixture store but
    // must not affect this deployment's backlog counts or retry buckets.
    store.addRound("12", {
      lastStatus: "Open",
      contractId: unrelatedContract,
      network,
      queueStatus: "queued",
      retryCount: 5,
    });
    store.addRound("13", {
      lastStatus: "Open",
      contractId,
      network: unrelatedNetwork,
      queueStatus: "in-flight",
      retryCount: 9,
    });

    let res = await get(server, "/status/backlog");
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as Record<string, unknown>).counts, {
      queued: 2,
      inFlight: 0,
      terminal: 0,
    });
    assert.deepEqual((res.body as Record<string, unknown>).retryBuckets, {
      "0": 2,
      "1": 0,
      "2-3": 0,
      "4-7": 0,
      "8+": 0,
    });

    assert.equal(queue.claim()?.roundId, "10");
    res = await get(server, "/status/backlog");
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as Record<string, unknown>).counts, {
      queued: 1,
      inFlight: 1,
      terminal: 0,
    });
    assert.deepEqual((res.body as Record<string, unknown>).retryBuckets, {
      "0": 2,
      "1": 0,
      "2-3": 0,
      "4-7": 0,
      "8+": 0,
    });

    // Release with a retry failure moves the round back to queued and bucket 1.
    queue.release("10", { retryCount: 1 });
    assert.equal(queue.claim()?.roundId, "11");
    queue.release("11", { retryCount: 2 });
    res = await get(server, "/status/backlog");
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as Record<string, unknown>).counts, {
      queued: 2,
      inFlight: 0,
      terminal: 0,
    });
    assert.deepEqual((res.body as Record<string, unknown>).retryBuckets, {
      "0": 0,
      "1": 1,
      "2-3": 1,
      "4-7": 0,
      "8+": 0,
    });

    assert.equal(queue.claim()?.roundId, "10");
    queue.release("10", { retryCount: 4 });
    assert.equal(queue.claim()?.roundId, "11");
    queue.release("11", { retryCount: 8 });
    res = await get(server, "/status/backlog");
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as Record<string, unknown>).retryBuckets, {
      "0": 0,
      "1": 0,
      "2-3": 0,
      "4-7": 1,
      "8+": 1,
    });

    queue.enqueue("14", { contractId, network, lastStatus: "Open" });
    assert.equal(queue.claim()?.roundId, "10");
    queue.complete("10", { lastStatus: "Settled" });
    assert.equal(queue.claim()?.roundId, "11");
    queue.complete("11", { lastStatus: "Voided" });
    res = await get(server, "/status/backlog");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      available: true,
      counts: { queued: 1, inFlight: 0, terminal: 2 },
      retryBuckets: { "0": 1, "1": 0, "2-3": 0, "4-7": 0, "8+": 0 },
      collectedAt: fakeTime.clock.toISOString(),
    });

    const serialized = JSON.stringify(res.body);
    assert.doesNotMatch(serialized, /roundId|wallet|contractId|network/i);
    for (const identifier of [
      contractId,
      unrelatedContract,
      network,
      unrelatedNetwork,
      "\"10\"",
      "\"11\"",
      "\"12\"",
      "\"13\"",
      "\"14\"",
    ]) {
      assert.equal(serialized.includes(identifier), false, `response leaked ${identifier}`);
    }
    assert.equal(rpcCalls, 0, "backlog must not fetch ledger data");
    assert.equal(drandCalls, 0, "backlog must not fetch Drand data");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("GET /status/backlog reports unavailable state without leaking raw errors", async () => {
  const secretDetail = "secret-token /var/lib/keeper-store.json wallet GABCDEF123456789 round 999";
  let rpcCalls = 0;
  const server = createStatusServer({
    host: "127.0.0.1",
    port: 0,
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB",
    network: "Test SDF Network ; September 2015",
    reader: {
      getRound: async () => {
        rpcCalls += 1;
        throw new Error("RPC must not be called");
      },
      getBidState: async () => {
        rpcCalls += 1;
        throw new Error("RPC must not be called");
      },
    },
    drand: {
      chain: () => ({ info: async () => ({ genesis_time: 1000, period: 3 }) }),
    } as never,
    storeRounds: () => {
      throw new Error(secretDetail);
    },
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));

  try {
    const res = await get(server, "/status/backlog");
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, {
      available: false,
      error: "queue backlog unavailable",
    });
    const serialized = JSON.stringify(res.body);
    assert.doesNotMatch(serialized, /secret-token|keeper-store|GABCDEF|999/);
    assert.equal(rpcCalls, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("GET /healthz returns healthy when upstream answers", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/healthz");
    assert.equal(res.status, 200);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.contractId, "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB");
    assert.ok(body.drand);
  });
});

test("GET /healthz returns 503 when drand is down", async () => {
  await withServer(
    makeSource({
      drand: {
        chain: () => ({
          info: async () => {
            throw new Error("drand down");
          },
        }),
      } as never,
    }),
    async (server) => {
      const res = await get(server, "/healthz");
      assert.equal(res.status, 503);
      const body = res.body as Record<string, unknown>;
      assert.equal(body.ok, false);
      assert.equal(body.reason, "health check failed");
      assert.doesNotMatch(JSON.stringify(body), /drand down/);
    },
  );
});

test("GET /healthz redacts secret-bearing upstream errors from the response body", async () => {
  const secretRpc = "https://rpc.example.internal/secret-token-abc123";
  await withServer(
    makeSource({
      reader: {
        getRound: async () => {
          throw new Error(`connection refused to ${secretRpc}`);
        },
        getBidState: async () => ({ revealed_value: null }) as never,
      },
      drand: {
        chain: () => ({
          info: async () => {
            throw new Error(`connection refused to ${secretRpc}`);
          },
        }),
      } as never,
    }),
    async (server) => {
      const res = await get(server, "/healthz");
      assert.equal(res.status, 503);
      const body = res.body as Record<string, unknown>;
      assert.equal(body.reason, "health check failed");
      const serialized = JSON.stringify(body);
      assert.doesNotMatch(serialized, /secret-token-abc123/);
      assert.doesNotMatch(serialized, /rpc\.example\.internal/);
    },
  );
});

test("GET /status returns 500-style payload shapes are JSON without crashing", async () => {
  await withServer(
    makeSource({
      reader: {
        getRound: async () => {
          throw new Error("unexpected upstream error");
        },
        getBidState: async () => ({ revealed_value: null }) as never,
      },
      storeRounds: () => [
        { roundId: "1", lastStatus: "Unknown", retryCount: 0 } as WatchedRound,
      ],
    }),
    async (server) => {
      // Server should still respond 200 for /status, because individual round
      // failures are surfaced as statuses, not HTTP errors.
      const res = await get(server, "/status");
      assert.equal(res.status, 200);
      const body = res.body as Record<string, unknown>;
      const rounds = body.rounds as Array<Record<string, unknown>>;
      assert.equal(rounds[0].status, "Unknown");
    },
  );
});

test("GET /status/health returns health shape", async () => {
  await withServer(makeSource(), async (server) => {
    const res = await get(server, "/status/health");
    assert.equal(res.status, 200);
    const body = res.body as Record<string, unknown>;
    assert.ok(body.health);
    assert.ok(body.now);
    const health = body.health as Record<string, unknown>;
    assert.ok(["ok", "degraded", "down"].includes(health.rpc as string));
    assert.ok(["ok", "degraded", "down"].includes(health.drand as string));
  });
});

test("rejects non-GET methods with 405 and Allow: GET at the server boundary", async () => {
  const source = makeSource({
    reader: {
      getRound: async () => {
        throw new Error("reader should not be called on non-GET requests");
      },
      getBidState: async () => {
        throw new Error("reader should not be called on non-GET requests");
      },
    },
  });

  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    const direct = await invokeHandler(source, "/status", method);
    assert.equal(direct.status, 405);
    assert.equal(direct.headers["allow"], "GET");
    assert.equal(direct.headers["content-type"], "application/json");
    assert.equal(direct.headers["cache-control"], "no-store");
    assert.equal(direct.headers["x-content-type-options"], "nosniff");
    assert.equal(direct.headers["x-frame-options"], "DENY");
    assert.equal(direct.headers["content-security-policy"], "frame-ancestors 'none'");
    const directBody = direct.body as Record<string, unknown>;
    assert.equal(directBody.error, "method not allowed");
    assert.equal(directBody.method, method);
    assert.deepEqual(directBody.allow, ["GET"]);
  }

  await withServer(source, async (server) => {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    for (const [method, path] of [
      ["POST", "/status"],
      ["PUT", "/status/rounds/1"],
      ["DELETE", "/healthz"],
      ["PATCH", "/status/health"],
      ["POST", "/"],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify({ probe: true }),
      });
      assert.equal(res.status, 405, `expected 405 for ${method} ${path}`);
      assert.equal(res.headers.get("allow"), "GET");
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'");
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.error, "method not allowed");
      assert.equal(body.method, method);
      assert.deepEqual(body.allow, ["GET"]);
    }
  });
});
