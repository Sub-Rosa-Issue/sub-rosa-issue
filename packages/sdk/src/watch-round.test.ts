import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createFakeTime, type FakeScheduler } from "@sub-rosa/time";
import {
  KeeperStatusClient,
  KeeperStatusTimeoutError,
  StatusApiError,
  StatusJsonParseError,
  StatusRedirectError,
  StatusResponseTooLargeError,
} from "./status-client.js";
import type { KeeperRoundStatusView } from "./status.js";
import {
  isTransientKeeperStatusError,
  watchKeeperRound,
  WatchRoundTimeoutError,
  type WatchKeeperRoundIterator,
  type WatchKeeperRoundOptions,
} from "./watch-round.js";

function makeView(overrides: Partial<KeeperRoundStatusView> = {}): KeeperRoundStatusView {
  return {
    roundId: "7",
    status: "Open",
    phase: "awaiting-drand",
    nextAction: "wait",
    commitDeadline: 100,
    revealDeadline: 200,
    revealRound: 3,
    revealReady: false,
    commitClosed: false,
    revealWindowOpen: false,
    voidableAfter: null,
    bidderCount: 2,
    revealedCount: 0,
    winner: null,
    winningValue: null,
    clearingRule: "HighestBid",
    settlement: "none",
    lastKeeperAction: null,
    lastError: null,
    retryCount: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

type ScriptEntry =
  | KeeperRoundStatusView
  | { http: number; body?: string }
  | { throw: unknown }
  | { delayMs: number; view: KeeperRoundStatusView }
  | "hang";

interface Harness {
  scheduler: FakeScheduler;
  iterator: WatchKeeperRoundIterator;
  calls: () => number;
  maxConcurrent: () => number;
  fetchSignals: AbortSignal[];
}

/** Real KeeperStatusClient + watcher, driven by a fake scheduler and scripted fetch. */
function harness(
  script: ScriptEntry[],
  watchOptions: WatchKeeperRoundOptions = {},
): Harness {
  const time = createFakeTime(1_700_000_000_000);
  let calls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const fetchSignals: AbortSignal[] = [];

  const fetchImpl: typeof fetch = async (_url, init) => {
    const entry = script[Math.min(calls, script.length - 1)];
    calls += 1;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    if (init?.signal) fetchSignals.push(init.signal);
    try {
      if (entry === "hang") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if ("throw" in entry) throw entry.throw;
      if ("delayMs" in entry) {
        await new Promise<void>((resolve) => {
          time.scheduler.setTimeout(resolve, entry.delayMs);
        });
        return new Response(JSON.stringify(entry.view), { status: 200 });
      }
      if ("http" in entry) {
        return new Response(entry.body ?? JSON.stringify({ error: `http ${entry.http}` }), {
          status: entry.http,
          headers: entry.http >= 300 && entry.http < 400 ? { Location: "http://elsewhere.test/" } : {},
        });
      }
      return new Response(JSON.stringify(entry), { status: 200 });
    } finally {
      concurrent -= 1;
    }
  };

  const client = new KeeperStatusClient({
    baseURL: "http://keeper.test",
    timeoutMs: 60_000,
    scheduler: time.scheduler,
    fetchImpl,
  });
  const iterator = watchKeeperRound(client, 7n, {
    pollIntervalMs: 1_000,
    scheduler: time.scheduler,
    clock: time.clock,
    ...watchOptions,
  });
  return {
    scheduler: time.scheduler,
    iterator,
    calls: () => calls,
    maxConcurrent: () => maxConcurrent,
    fetchSignals,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
}

async function advance(scheduler: FakeScheduler, ms: number): Promise<void> {
  scheduler.advance(ms);
  await flush();
}

describe("watchKeeperRound", () => {
  it("emits the initial snapshot and meaningful changes, suppressing identical reads, until Settled", async () => {
    const open = makeView();
    const revealing1 = makeView({
      status: "Revealing", phase: "revealing", revealReady: true,
      commitClosed: true, revealWindowOpen: true, revealedCount: 1,
    });
    const revealing2 = { ...revealing1, revealedCount: 2 };
    const settled = makeView({
      status: "Settled", phase: "complete", nextAction: "none", revealedCount: 2,
      winner: "GWINNER", winningValue: "42", settlement: "terminal",
    });
    const h = harness([
      open,
      // Only updatedAt/retryCount move: not a meaningful change.
      { ...open, updatedAt: "2026-01-01T00:00:01.000Z", retryCount: 5 },
      revealing1,
      { ...revealing1, updatedAt: "2026-01-01T00:00:02.000Z" },
      revealing2,
      settled,
    ]);

    const seen: KeeperRoundStatusView[] = [];
    let pending = h.iterator.next();
    await flush();
    seen.push((await pending).value as KeeperRoundStatusView);
    assert.equal(h.calls(), 1);

    // The poll interval runs from the read: no refetch before it elapses.
    pending = h.iterator.next();
    await advance(h.scheduler, 999);
    assert.equal(h.calls(), 1);
    await advance(h.scheduler, 1); // duplicate Open read, suppressed; waits again
    assert.equal(h.calls(), 2);
    await advance(h.scheduler, 1_000); // Revealing, revealedCount 1
    seen.push((await pending).value as KeeperRoundStatusView);

    pending = h.iterator.next();
    await advance(h.scheduler, 1_000); // duplicate Revealing read, suppressed
    await advance(h.scheduler, 1_000); // revealedCount 2
    seen.push((await pending).value as KeeperRoundStatusView);

    pending = h.iterator.next();
    await advance(h.scheduler, 1_000); // Settled
    seen.push((await pending).value as KeeperRoundStatusView);

    assert.deepEqual(
      seen.map((v) => [v.status, v.revealedCount]),
      [["Open", 0], ["Revealing", 1], ["Revealing", 2], ["Settled", 2]],
    );
    assert.equal(seen[3].winner, "GWINNER");
    assert.deepEqual(await h.iterator.next(), { done: true, value: undefined });
    await advance(h.scheduler, 10_000);
    assert.equal(h.calls(), 6);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("stops after Voided", async () => {
    const h = harness([
      makeView({ status: "Cleared", phase: "ready-to-settle", settlement: "pending" }),
      makeView({ status: "Voided", phase: "complete", settlement: "terminal" }),
    ]);
    const first = h.iterator.next();
    await flush();
    assert.equal((await first).value?.status, "Cleared");
    const second = h.iterator.next();
    await advance(h.scheduler, 1_000);
    assert.equal((await second).value?.status, "Voided");
    assert.deepEqual(await h.iterator.next(), { done: true, value: undefined });
    await advance(h.scheduler, 10_000);
    assert.equal(h.calls(), 2);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("keeps polling through Unknown, then emits NotFound and stops", async () => {
    const h = harness([
      makeView({ status: "Unknown", phase: "awaiting-drand" }),
      makeView({ status: "Unknown", phase: "awaiting-drand", updatedAt: "2026-01-01T00:00:01.000Z" }),
      makeView({ status: "NotFound", phase: "complete", nextAction: "none" }),
    ]);
    const first = h.iterator.next();
    await flush();
    assert.equal((await first).value?.status, "Unknown");
    const second = h.iterator.next();
    await advance(h.scheduler, 1_000); // duplicate Unknown, suppressed
    await advance(h.scheduler, 1_000); // NotFound
    assert.equal((await second).value?.status, "NotFound");
    assert.deepEqual(await h.iterator.next(), { done: true, value: undefined });
    await advance(h.scheduler, 10_000);
    assert.equal(h.calls(), 3);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("backs off with a cap through a transient outage, then settles", async () => {
    const h = harness(
      [
        makeView(),
        { http: 503 },
        { throw: new TypeError("fetch failed") },
        { http: 429 },
        makeView({ status: "Settled", phase: "complete", settlement: "terminal" }),
      ],
      { initialBackoffMs: 500, backoffMultiplier: 2, maxBackoffMs: 1_200 },
    );
    const first = h.iterator.next();
    await flush();
    assert.equal((await first).value?.status, "Open");

    const second = h.iterator.next();
    await advance(h.scheduler, 1_000); // poll -> 503, backoff 500 starts
    assert.equal(h.calls(), 2);
    await advance(h.scheduler, 499);
    assert.equal(h.calls(), 2);
    await advance(h.scheduler, 1); // network error, backoff 1000 starts
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 999);
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 1); // 429, backoff would be 2000, capped at 1200
    assert.equal(h.calls(), 4);
    await advance(h.scheduler, 1_199);
    assert.equal(h.calls(), 4);
    await advance(h.scheduler, 1); // recovered: Settled
    assert.equal(h.calls(), 5);
    assert.equal((await second).value?.status, "Settled");
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("resets the backoff after a successful read", async () => {
    const open = makeView();
    const h = harness(
      [
        { http: 500 },
        open,
        { http: 500 },
        makeView({ status: "Settled", phase: "complete", settlement: "terminal" }),
      ],
      { initialBackoffMs: 500, backoffMultiplier: 4, maxBackoffMs: 30_000 },
    );
    const first = h.iterator.next();
    await flush(); // 500, backoff 500
    assert.equal(h.calls(), 1);
    await advance(h.scheduler, 500); // Open
    assert.equal((await first).value?.status, "Open");

    const second = h.iterator.next();
    await advance(h.scheduler, 1_000); // poll -> 500 again
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 499);
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 1); // backoff was reset to 500, not 2000
    assert.equal(h.calls(), 4);
    assert.equal((await second).value?.status, "Settled");
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("surfaces permanent failures immediately without retrying", async () => {
    const cases: Array<{ entry: ScriptEntry; check: (error: unknown) => boolean }> = [
      { entry: { http: 404 }, check: (e) => e instanceof StatusApiError && e.status === 404 },
      { entry: { http: 400 }, check: (e) => e instanceof StatusApiError && e.status === 400 },
      { entry: { http: 200, body: "{not-json" }, check: (e) => e instanceof StatusJsonParseError },
      { entry: { http: 302 }, check: (e) => e instanceof StatusRedirectError },
    ];
    for (const { entry, check } of cases) {
      const h = harness([makeView(), entry, makeView({ status: "Settled" })]);
      const first = h.iterator.next();
      await flush();
      assert.equal((await first).value?.status, "Open");
      const second = h.iterator.next();
      const rejection = assert.rejects(second, (error: unknown) => check(error));
      await advance(h.scheduler, 1_000);
      await rejection;
      await advance(h.scheduler, 60_000);
      assert.equal(h.calls(), 2, "permanent failure must not be retried");
      assert.equal(h.scheduler.pendingCount(), 0);
    }
  });

  it("cancellation during a wait rejects with the signal reason and releases timers", async () => {
    const stop = new AbortController();
    const reason = new Error("consumer went away");
    const h = harness([makeView(), makeView({ status: "Settled" })], { signal: stop.signal });
    const first = h.iterator.next();
    await flush();
    assert.equal((await first).value?.status, "Open");

    const second = h.iterator.next();
    await flush();
    assert.equal(h.scheduler.pendingCount(), 1); // the poll wait
    const rejection = assert.rejects(second, (error: unknown) => error === reason);
    stop.abort(reason);
    await rejection;
    assert.equal(h.scheduler.pendingCount(), 0);
    await advance(h.scheduler, 10_000);
    assert.equal(h.calls(), 1);
  });

  it("cancellation during an in-flight request aborts the fetch", async () => {
    const stop = new AbortController();
    const reason = new Error("stop now");
    const h = harness(["hang"], { signal: stop.signal });
    const pending = h.iterator.next();
    await flush();
    assert.equal(h.calls(), 1);
    const rejection = assert.rejects(pending, (error: unknown) => error === reason);
    stop.abort(reason);
    await rejection;
    assert.equal(h.fetchSignals[0].aborted, true);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("an already-aborted signal rejects before any request", async () => {
    const stop = new AbortController();
    const reason = new Error("already done");
    stop.abort(reason);
    const h = harness([makeView()], { signal: stop.signal });
    await assert.rejects(h.iterator.next(), (error: unknown) => error === reason);
    assert.equal(h.calls(), 0);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("breaking out of the loop releases the pending wait", async () => {
    const h = harness([makeView(), makeView({ status: "Settled" })]);
    const seen: string[] = [];
    const consuming = (async () => {
      for await (const view of h.iterator) {
        seen.push(view.status);
        break;
      }
    })();
    await flush();
    await consuming;
    assert.deepEqual(seen, ["Open"]);
    assert.equal(h.scheduler.pendingCount(), 0);
    await advance(h.scheduler, 10_000);
    assert.equal(h.calls(), 1);
  });

  it("return() during a wait resolves the pending next as done and releases timers", async () => {
    const h = harness([makeView(), makeView({ status: "Settled" })]);
    const first = h.iterator.next();
    await flush();
    assert.equal((await first).value?.status, "Open");
    const second = h.iterator.next();
    await flush();
    assert.equal(h.scheduler.pendingCount(), 1);
    const returned = h.iterator.return();
    assert.deepEqual(await second, { done: true, value: undefined });
    assert.deepEqual(await returned, { done: true, value: undefined });
    assert.equal(h.scheduler.pendingCount(), 0);
    await advance(h.scheduler, 10_000);
    assert.equal(h.calls(), 1);
  });

  it("return() during an in-flight request aborts it and resolves done", async () => {
    const h = harness(["hang"]);
    const pending = h.iterator.next();
    await flush();
    assert.equal(h.calls(), 1);
    const returned = h.iterator.return();
    assert.deepEqual(await pending, { done: true, value: undefined });
    assert.deepEqual(await returned, { done: true, value: undefined });
    assert.equal(h.fetchSignals[0].aborted, true);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("throws WatchRoundTimeoutError when the budget expires during a wait", async () => {
    const open = makeView();
    const h = harness([open, { ...open, updatedAt: "2026-01-01T00:00:01.000Z" }, { ...open, updatedAt: "2026-01-01T00:00:02.000Z" }], {
      maxDurationMs: 2_500,
    });
    const first = h.iterator.next();
    await flush();
    assert.equal((await first).value?.status, "Open");
    const second = h.iterator.next();
    const rejection = assert.rejects(second, (error: unknown) => {
      assert.ok(error instanceof WatchRoundTimeoutError);
      assert.equal(error.roundId, "7");
      assert.equal(error.maxDurationMs, 2_500);
      assert.equal(error.lastView?.status, "Open");
      return true;
    });
    await advance(h.scheduler, 1_000); // duplicate read at t=1000
    await advance(h.scheduler, 1_000); // duplicate read at t=2000
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 499);
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 1); // budget expires at t=2500, mid-wait
    await rejection;
    assert.equal(h.calls(), 3, "no poll after the budget expires");
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("throws WatchRoundTimeoutError when the budget expires during a request", async () => {
    const h = harness(["hang"], { maxDurationMs: 500 });
    const pending = h.iterator.next();
    await flush();
    assert.equal(h.calls(), 1);
    const rejection = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof WatchRoundTimeoutError);
      assert.equal(error.lastView, null);
      return true;
    });
    await advance(h.scheduler, 500);
    await rejection;
    assert.equal(h.fetchSignals[0].aborted, true);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("never has more than one request in flight, even with concurrent next() calls", async () => {
    const h = harness([
      { delayMs: 500, view: makeView() },
      { delayMs: 500, view: makeView({ status: "Revealing", phase: "revealing", revealedCount: 1 }) },
      { delayMs: 500, view: makeView({ status: "Settled", phase: "complete", settlement: "terminal" }) },
    ]);
    const first = h.iterator.next();
    const second = h.iterator.next();
    const third = h.iterator.next();
    await flush();
    assert.equal(h.calls(), 1);
    await advance(h.scheduler, 500); // first read lands; poll wait starts
    assert.equal((await first).value?.status, "Open");
    await advance(h.scheduler, 1_000); // poll wait ends, second request starts
    assert.equal(h.calls(), 2);
    await advance(h.scheduler, 500);
    assert.equal((await second).value?.status, "Revealing");
    await advance(h.scheduler, 1_000);
    assert.equal(h.calls(), 3);
    await advance(h.scheduler, 500);
    assert.equal((await third).value?.status, "Settled");
    assert.equal(h.maxConcurrent(), 1);
    assert.equal(h.scheduler.pendingCount(), 0);
  });

  it("validates options eagerly", () => {
    const source = { getRound: async () => makeView() };
    assert.throws(() => watchKeeperRound(source, 7, { pollIntervalMs: 0 }), /pollIntervalMs/);
    assert.throws(() => watchKeeperRound(source, 7, { initialBackoffMs: -1 }), /initialBackoffMs/);
    assert.throws(() => watchKeeperRound(source, 7, { maxBackoffMs: Number.NaN }), /maxBackoffMs/);
    assert.throws(() => watchKeeperRound(source, 7, { backoffMultiplier: 0.5 }), /backoffMultiplier/);
    assert.throws(() => watchKeeperRound(source, 7, { maxDurationMs: 0 }), /maxDurationMs/);
    assert.throws(() => watchKeeperRound(source, "  "), /roundId/);
  });
});

describe("isTransientKeeperStatusError", () => {
  it("classifies transient vs permanent failures", () => {
    assert.equal(isTransientKeeperStatusError(new KeeperStatusTimeoutError(1_000)), true);
    assert.equal(isTransientKeeperStatusError(new StatusApiError(429, { error: "slow down" })), true);
    assert.equal(isTransientKeeperStatusError(new StatusApiError(500, { error: "boom" })), true);
    assert.equal(isTransientKeeperStatusError(new StatusApiError(503, { error: "down" })), true);
    assert.equal(isTransientKeeperStatusError(new TypeError("fetch failed")), true);
    assert.equal(
      isTransientKeeperStatusError(Object.assign(new Error("reset"), { code: "ECONNRESET" })),
      true,
    );
    assert.equal(
      isTransientKeeperStatusError(
        new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "UND_ERR_SOCKET" }) }),
      ),
      true,
    );

    assert.equal(isTransientKeeperStatusError(new StatusApiError(404, { error: "no round" })), false);
    assert.equal(isTransientKeeperStatusError(new StatusApiError(400, { error: "bad" })), false);
    assert.equal(isTransientKeeperStatusError(new StatusJsonParseError(200)), false);
    assert.equal(isTransientKeeperStatusError(new StatusRedirectError(302, false)), false);
    assert.equal(isTransientKeeperStatusError(new StatusResponseTooLargeError(200, 10)), false);
    assert.equal(isTransientKeeperStatusError(new DOMException("Aborted", "AbortError")), false);
    assert.equal(isTransientKeeperStatusError(new Error("programming error")), false);
    assert.equal(isTransientKeeperStatusError("nope"), false);
  });
});
