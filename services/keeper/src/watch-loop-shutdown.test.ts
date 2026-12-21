// Copyright (c) 2026 Sub Rosa contributors
// watch-loop-shutdown.test.ts (#746)
//
// Graceful watch-loop shutdown: stop claiming new work on cancellation,
// drain the in-flight tick within a bound, report unfinished work without
// marking it complete, and make repeated shutdown/signals safe.
//
// Everything is deterministic: FakeClock/FakeScheduler drive every timer
// and deferred promises stand in for in-flight chain work. No real waits.

import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { SubRosaClient } from "@sub-rosa/sdk";
import type { DrandClient } from "@sub-rosa/tlock";
import { createFakeTime } from "@sub-rosa/time";

import type { ResumableCheckpoint } from "./checkpoint.js";
import { KeeperQueue } from "./queue.js";
import { createSettlementGuard } from "./settlement-guard.js";
import { KeeperStore } from "./store.js";
import {
  createGracefulShutdown,
  parseShutdownTimeoutMs,
  startWatchLoop,
} from "./watch-loop.js";

const START_MS = 1_700_000_000_000;
const CONTRACT_ID = "CSHUTDOWN";
const NETWORK = "testnet";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("createGracefulShutdown", () => {
  it("idle shutdown reports nothing unfinished and is idempotent", async () => {
    const { clock, scheduler } = createFakeTime(START_MS);
    const controller = createGracefulShutdown({
      drainTimeoutMs: 1_000,
      clock,
      scheduler,
    });

    const first = controller.shutdown({ signal: "SIGINT" });
    const second = controller.shutdown({ signal: "SIGTERM", drainTimeoutMs: 5 });
    assert.strictEqual(first, second, "duplicate shutdown joins the same promise");

    const report = await first;
    assert.deepEqual(report.completed, []);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.unfinished, []);
    assert.equal(report.timedOut, false);
    assert.equal(report.signal, "SIGINT", "the first request wins");
    assert.equal(report.drainTimeoutMs, 1_000);
    assert.equal(scheduler.pendingCount(), 0, "no drain timer left behind");
  });

  it("drains an active job that finishes inside the bound", async () => {
    const { clock, scheduler } = createFakeTime(START_MS);
    const controller = createGracefulShutdown({
      drainTimeoutMs: 1_000,
      clock,
      scheduler,
    });
    const job = deferred<string>();
    const tracked = controller.track("round:1", job.promise);

    const shutdown = controller.shutdown("SIGTERM");
    assert.equal(controller.isStopping(), true);
    job.resolve("done");

    const report = await shutdown;
    assert.equal(await tracked, "done");
    assert.deepEqual(report.completed, ["round:1"]);
    assert.deepEqual(report.unfinished, []);
    assert.equal(report.timedOut, false);
    assert.equal(report.signal, "SIGTERM");
    assert.equal(scheduler.pendingCount(), 0, "drain timer cleared on drain");
  });

  it("bounds a hung job, reports it unfinished, and ignores its late outcome", async () => {
    const { clock, scheduler } = createFakeTime(START_MS);
    const controller = createGracefulShutdown({
      drainTimeoutMs: 200,
      clock,
      scheduler,
    });
    const job = deferred<string>();
    controller.track("round:9", job.promise).catch(() => {});

    const shutdown = controller.shutdown({ signal: "SIGINT" });
    scheduler.advance(199);
    await flush();
    scheduler.advance(1);

    const report = await shutdown;
    assert.equal(report.timedOut, true);
    assert.deepEqual(report.unfinished, ["round:9"]);
    assert.deepEqual(report.completed, []);
    assert.equal(scheduler.pendingCount(), 0);

    // The detached job finishing later must not rewrite the report.
    job.resolve("too late");
    await flush();
    assert.deepEqual(report.unfinished, ["round:9"]);
    assert.deepEqual(report.completed, []);
    assert.strictEqual(controller.shutdown(), shutdown);
  });

  it("records a job that fails during the drain as failed, not completed", async () => {
    const { clock, scheduler } = createFakeTime(START_MS);
    const controller = createGracefulShutdown({
      drainTimeoutMs: 1_000,
      clock,
      scheduler,
    });
    const job = deferred<string>();
    controller.track("round:2", job.promise).catch(() => {});

    const shutdown = controller.shutdown();
    job.reject(new Error("rpc down"));

    const report = await shutdown;
    assert.deepEqual(report.failed, ["round:2"]);
    assert.deepEqual(report.completed, []);
    assert.deepEqual(report.unfinished, []);
    assert.equal(report.timedOut, false);
    assert.equal(report.signal, null);
  });

  it("duplicate signals join one shutdown and dispose removes the listeners", async () => {
    const { clock, scheduler } = createFakeTime(START_MS);
    const controller = createGracefulShutdown({
      drainTimeoutMs: 500,
      clock,
      scheduler,
    });
    const target = new EventEmitter();
    const seen: string[] = [];
    const dispose = controller.installSignalHandlers({
      target,
      onSignal: (signal) => seen.push(signal),
    });
    assert.equal(target.listenerCount("SIGINT"), 1);
    assert.equal(target.listenerCount("SIGTERM"), 1);

    const job = deferred<void>();
    controller.track("round:3", job.promise);
    target.emit("SIGINT");
    target.emit("SIGINT");
    target.emit("SIGTERM");
    assert.deepEqual(seen, ["SIGINT", "SIGINT", "SIGTERM"]);

    job.resolve();
    const report = await controller.shutdown();
    assert.equal(report.signal, "SIGINT", "first signal wins");
    assert.deepEqual(report.completed, ["round:3"]);

    dispose();
    dispose(); // idempotent
    assert.equal(target.listenerCount("SIGINT"), 0);
    assert.equal(target.listenerCount("SIGTERM"), 0);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it("rejects an invalid drain bound and parses the env override", () => {
    assert.throws(
      () => createGracefulShutdown({ drainTimeoutMs: -1 }),
      RangeError,
    );
    assert.throws(
      () => createGracefulShutdown({ drainTimeoutMs: Number.NaN }),
      RangeError,
    );
    assert.equal(parseShutdownTimeoutMs(undefined), undefined);
    assert.equal(parseShutdownTimeoutMs("  "), undefined);
    assert.equal(parseShutdownTimeoutMs("250"), 250);
    assert.throws(() => parseShutdownTimeoutMs("-5"), /KEEPER_SHUTDOWN_TIMEOUT_MS/);
  });
});

// ── Watch-loop integration ────────────────────────────────────────────────

const previousRoundIds = process.env.WATCH_ROUND_IDS;
let storeDir: string;
let storePath: string;

beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-shutdown-"));
  storePath = path.join(storeDir, "store.json");
});

afterEach(() => {
  if (previousRoundIds === undefined) delete process.env.WATCH_ROUND_IDS;
  else process.env.WATCH_ROUND_IDS = previousRoundIds;
  fs.rmSync(storeDir, { recursive: true, force: true });
});

interface LoopFixture {
  handle: ReturnType<typeof startWatchLoop>;
  store: KeeperStore;
  queue: KeeperQueue;
  scheduler: ReturnType<typeof createFakeTime>["scheduler"];
  markedSteps: string[];
  getRoundCalls: string[];
  logs: string[];
}

function startLoop(options: {
  roundIds: string;
  getRound: (id: bigint) => Promise<unknown>;
  drainTimeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  isStopping?: () => boolean;
  initialStatus?: string;
}): LoopFixture {
  process.env.WATCH_ROUND_IDS = options.roundIds;
  const { clock, scheduler } = createFakeTime(START_MS);
  const store = new KeeperStore(storePath, undefined, clock);
  for (const id of options.roundIds.split(",")) {
    store.addRound(id.trim(), {
      contractId: CONTRACT_ID,
      network: NETWORK,
      lastStatus: options.initialStatus ?? "Open",
    });
  }
  const queue = new KeeperQueue(store, {
    contractId: CONTRACT_ID,
    network: NETWORK,
  });
  const markedSteps: string[] = [];
  const checkpoint: ResumableCheckpoint = {
    isComplete: () => false,
    markComplete: (roundId, step) => {
      markedSteps.push(`${roundId}:${step}`);
    },
    read: () => undefined,
    listRoundIds: () => [],
    verifyHashes: async () => [],
    reconcile: () => [],
  };
  const getRoundCalls: string[] = [];
  const sdk = {
    getRound: async (id: bigint) => {
      getRoundCalls.push(id.toString());
      return options.getRound(id);
    },
  } as unknown as SubRosaClient;
  const logs: string[] = [];
  const handle = startWatchLoop({
    sdk,
    drand: {} as DrandClient,
    log: (m) => logs.push(m),
    pollMs: options.pollMs ?? 60_000,
    contractId: CONTRACT_ID,
    network: NETWORK,
    store,
    queue,
    settlementGuard: createSettlementGuard(clock),
    checkpoint,
    owner: "shutdown-test",
    leaseMs: 60_000,
    drainTimeoutMs: options.drainTimeoutMs ?? 1_000,
    time: { clock, scheduler },
    signal: options.signal,
    isStopping: options.isStopping,
  });
  return { handle, store, queue, scheduler, markedSteps, getRoundCalls, logs };
}

const settledRound = {
  status: { tag: "Settled" },
  reveal_round: "1",
  reveal_deadline: "0",
  commit_deadline: "0",
  bidders: [],
};

describe("watch loop graceful shutdown", () => {
  it("idle shutdown exits without waiting out the poll interval", async () => {
    const fixture = startLoop({
      roundIds: "1",
      // Round already terminal in the store, so nothing is ever claimed.
      initialStatus: "Settled",
      getRound: async () => settledRound,
    });
    await flush();
    await flush();

    const report = await fixture.handle.shutdown({ signal: "SIGTERM" });
    assert.equal(report.signal, "SIGTERM");
    assert.equal(report.timedOut, false);
    assert.deepEqual(report.unfinished, []);
    assert.equal(
      fixture.scheduler.pendingCount(),
      0,
      "poll sleep timer removed on shutdown",
    );
    // Repeated shutdown returns the same settled report.
    assert.strictEqual(
      fixture.handle.shutdown(),
      fixture.handle.shutdown(),
    );
    assert.deepEqual(await fixture.handle.shutdown(), report);
  });

  it("drains the active tick and never claims the next round", async () => {
    const gate = deferred<void>();
    let round1Calls = 0;
    const fixture = startLoop({
      roundIds: "1,2",
      getRound: async (id) => {
        if (id === 1n && ++round1Calls === 1) await gate.promise;
        return settledRound;
      },
    });

    while (fixture.getRoundCalls.length === 0) await flush();
    const shutdown = fixture.handle.shutdown({ signal: "SIGINT" });
    // Duplicate shutdown while draining joins the same drain.
    assert.strictEqual(fixture.handle.shutdown("SIGTERM"), shutdown);
    gate.resolve();

    const report = await shutdown;
    assert.deepEqual(report.completed, ["1"]);
    assert.deepEqual(report.unfinished, ["2"], "unstarted round reported");
    assert.equal(report.timedOut, false);
    assert.ok(
      !fixture.getRoundCalls.includes("2"),
      "no new work scheduled after cancellation",
    );
    assert.equal(fixture.store.getRound("1")?.lastStatus, "Settled");
    assert.equal(fixture.store.getRound("2")?.lastStatus, "Open");
    assert.equal(fixture.scheduler.pendingCount(), 0);
  });

  it("hung tick times out unfinished: not completed, checkpoint and lease preserved", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const fixture = startLoop({
      roundIds: "1",
      drainTimeoutMs: 200,
      getRound: async () => {
        if (++calls === 1) await gate.promise;
        return settledRound;
      },
    });

    while (fixture.getRoundCalls.length === 0) await flush();
    const shutdown = fixture.handle.shutdown({ signal: "SIGINT" });
    fixture.scheduler.advance(200);

    const report = await shutdown;
    assert.equal(report.timedOut, true);
    assert.deepEqual(report.completed, []);
    assert.deepEqual(report.unfinished, ["1"]);

    const round = fixture.store.getRound("1");
    assert.equal(round?.lastStatus, "Open", "not marked complete/terminal");
    assert.match(round?.lastError ?? "", /Shutdown timeout/);
    assert.equal(round?.queueStatus, "queued", "released for a later run");
    assert.deepEqual(fixture.markedSteps, [], "no checkpoint step recorded");
    assert.equal(
      fixture.store.getLease("1", {
        contractId: CONTRACT_ID,
        network: NETWORK,
      })?.owner,
      "shutdown-test",
      "lease kept until expiry while the hung job may still land",
    );
    assert.equal(fixture.scheduler.pendingCount(), 0);

    // The hung tick eventually finishing detached must not retroactively
    // mark the round complete in the store.
    gate.resolve();
    await flush();
    await flush();
    assert.equal(fixture.store.getRound("1")?.lastStatus, "Open");
  });

  it("AbortSignal starts the same bounded drain", async () => {
    const abort = new AbortController();
    const gate = deferred<void>();
    let calls = 0;
    const fixture = startLoop({
      roundIds: "1",
      signal: abort.signal,
      getRound: async () => {
        if (++calls === 1) await gate.promise;
        return settledRound;
      },
    });

    while (fixture.getRoundCalls.length === 0) await flush();
    abort.abort();
    gate.resolve();

    const report = await fixture.handle.done;
    assert.equal(report.signal, "abort");
    assert.deepEqual(report.completed, ["1"]);
    assert.equal(report.timedOut, false);
    assert.equal(fixture.scheduler.pendingCount(), 0);
  });

  it("legacy isStopping flag bounds a hung tick via shutdownTimeoutMs alias", async () => {
    let stopping = false;
    process.env.WATCH_ROUND_IDS = "1";
    const { clock, scheduler } = createFakeTime(START_MS);
    const store = new KeeperStore(storePath, undefined, clock);
    store.addRound("1", {
      contractId: CONTRACT_ID,
      network: NETWORK,
      lastStatus: "Open",
    });
    let started = false;
    const { runWatchLoop } = await import("./watch-loop.js");
    const loopPromise = runWatchLoop({
      sdk: {
        getRound: async () => {
          started = true;
          return new Promise(() => {});
        },
      } as unknown as SubRosaClient,
      drand: {} as DrandClient,
      log: () => {},
      pollMs: 1_000,
      contractId: CONTRACT_ID,
      network: NETWORK,
      store,
      settlementGuard: createSettlementGuard(clock),
      isStopping: () => stopping,
      shutdownTimeoutMs: 200,
      time: { clock, scheduler },
    });

    while (!started) await flush();
    stopping = true;
    scheduler.advance(50); // poll notices the flag, drain starts
    scheduler.advance(250); // drain bound elapses

    const report = await loopPromise;
    assert.equal(report.timedOut, true);
    assert.deepEqual(report.unfinished, ["1"]);
    assert.match(store.getRound("1")?.lastError ?? "", /Shutdown timeout/);
  });
});
