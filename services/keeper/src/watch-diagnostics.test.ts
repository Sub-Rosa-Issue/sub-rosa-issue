// Copyright (c) 2026 Sub Rosa contributors
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import type { SubRosaClient } from "@sub-rosa/sdk";
import type { DrandClient } from "@sub-rosa/tlock";
import { createFakeTime } from "@sub-rosa/time";

import { createSettlementGuard } from "./settlement-guard.js";
import { KeeperStore } from "./store.js";
import { runWatchLoop } from "./watch-loop.js";
import {
  DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE,
  WatchDiagnosticHistory,
  type WatchAttemptOutcome,
} from "./watch-diagnostics.js";

const TEST_STORE_PATH = path.join(process.cwd(), ".test-watch-diagnostics-store.json");
const previousRoundIds = process.env.WATCH_ROUND_IDS;

before(() => {
  process.env.WATCH_ROUND_IDS = "1";
});

after(() => {
  if (previousRoundIds === undefined) {
    delete process.env.WATCH_ROUND_IDS;
  } else {
    process.env.WATCH_ROUND_IDS = previousRoundIds;
  }
});

function cleanUp() {
  if (fs.existsSync(TEST_STORE_PATH)) fs.unlinkSync(TEST_STORE_PATH);
  for (const file of fs.readdirSync(process.cwd())) {
    if (file.startsWith(".test-watch-diagnostics-store.json.")) {
      fs.unlinkSync(path.join(process.cwd(), file));
    }
  }
}

beforeEach(cleanUp);
afterEach(cleanUp);

describe("WatchDiagnosticHistory", () => {
  it("evicts the oldest attempts when the bounded buffer is full (fake clock)", () => {
    const fakeTime = createFakeTime(1_700_000_000_000);
    const history = new WatchDiagnosticHistory({
      capacity: 3,
      maxPageSize: 10,
      clock: fakeTime.clock,
    });

    for (let i = 1; i <= 5; i++) {
      fakeTime.clock.advance(1000);
      history.record({
        roundId: 1n,
        step: "settle",
        durationMs: i,
        outcome: "success",
      });
    }

    assert.equal(history.size(), 3);
    const page = history.forRound(1n, { limit: 10 });
    assert.equal(page.total, 3);
    // Newest-first: the last three recorded attempts, newest at index 0.
    assert.deepEqual(
      page.attempts.map((a) => a.durationMs),
      [5, 4, 3],
    );
    assert.equal(page.attempts[0].timestamp, fakeTime.clock.toISOString());
  });

  it("keeps interleaved attempts for two concurrent rounds separate", () => {
    const fakeTime = createFakeTime(1_700_000_000_000);
    const history = new WatchDiagnosticHistory({ capacity: 10, clock: fakeTime.clock });

    history.record({
      roundId: 1n,
      step: "settle",
      durationMs: 10,
      outcome: "retryable_failure",
    });
    fakeTime.clock.advance(5);
    history.record({
      roundId: 2n,
      step: "open-reveal",
      durationMs: 20,
      outcome: "success",
    });
    fakeTime.clock.advance(5);
    history.record({
      roundId: 1n,
      step: "settle",
      durationMs: 30,
      outcome: "success",
    });

    const round1 = history.forRound(1n);
    const round2 = history.forRound(2n);
    assert.deepEqual(
      round1.attempts.map((a) => a.outcome),
      ["success", "retryable_failure"],
    );
    assert.equal(round2.attempts.length, 1);
    assert.equal(round2.attempts[0].roundId, "2");
    assert.equal(round2.attempts[0].step, "open-reveal");
  });

  it("returns an empty page for a round with no history", () => {
    const history = new WatchDiagnosticHistory();
    const page = history.forRound(42n);
    assert.deepEqual(page.attempts, []);
    assert.equal(page.total, 0);
    assert.equal(page.limit, DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE);
    assert.equal(page.maxPageSize, DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE);
  });

  it("clamps page size to the maximum and returns newest-first attempts", () => {
    const fakeTime = createFakeTime(1_700_000_000_000);
    const history = new WatchDiagnosticHistory({
      capacity: 10,
      maxPageSize: 3,
      clock: fakeTime.clock,
    });

    for (let i = 1; i <= 5; i++) {
      fakeTime.clock.advance(1000);
      history.record({
        roundId: 7n,
        step: "reveal",
        durationMs: i * 10,
        outcome: "success",
      });
    }

    const byDefault = history.forRound(7n);
    assert.equal(byDefault.total, 5);
    assert.equal(byDefault.limit, 3);
    assert.deepEqual(byDefault.attempts.map((a) => a.durationMs), [50, 40, 30]);

    const large = history.forRound(7n, { limit: 99 });
    assert.equal(large.limit, 3);
    assert.deepEqual(large.attempts.map((a) => a.durationMs), [50, 40, 30]);

    const small = history.forRound(7n, { limit: 2 });
    assert.equal(small.limit, 2);
    assert.deepEqual(small.attempts.map((a) => a.durationMs), [50, 40]);
  });

  it("drops raw errors and transaction payloads from recorded attempts", () => {
    const history = new WatchDiagnosticHistory({ capacity: 5 });
    history.record({
      roundId: 1n,
      step: "settle",
      durationMs: 12,
      outcome: "retryable_failure",
      error: new Error("secret raw RPC error"),
      transaction: { payload: "signed-transaction-bytes" },
    } as never);
    const serialized = JSON.stringify(history.forRound(1n));
    assert.doesNotMatch(serialized, /secret raw RPC error|signed-transaction-bytes/);
    assert.deepEqual(
      Object.keys(history.forRound(1n).attempts[0]).sort(),
      ["durationMs", "outcome", "roundId", "step", "timestamp"],
    );
  });
});

function createSettlingSdk(
  clock: { advance(ms: number): void },
  outcomes: Array<"fail" | "succeed">,
) {
  let status = "Cleared";
  let calls = 0;
  const sdk = {
    async getRound(id: bigint) {
      if (id !== 1n) throw new Error(`HostError: RoundNotFound(${id})`);
      clock.advance(10);
      return {
        status: { tag: status },
        reveal_round: 1n,
        commit_deadline: 0n,
        reveal_deadline: 1_000_000n,
        clearing_rule: { tag: "HighestBid" },
        bidders: ["GWINNER"],
        winner: "GWINNER",
        winning_bid: 100n,
      };
    },
    async getBiddersPage() {
      return { data: ["GWINNER"], next_cursor: 0, total: 1 };
    },
    async getBidState() {
      return {
        escrow: 100n,
        revealed_value: 100n,
        settled: false,
        valid: true,
      };
    },
    async settle() {
      const outcome = outcomes[calls] ?? "succeed";
      calls += 1;
      clock.advance(25);
      if (outcome === "fail") {
        throw new Error("fetch failed: ETIMEDOUT");
      }
      status = "Settled";
    },
    async clear() {
      throw new Error("clear must not run");
    },
    async void() {
      throw new Error("void must not run");
    },
    async openReveal() {
      throw new Error("openReveal must not run");
    },
    async *bidders() {},
    async getSeal() {
      return null;
    },
  };
  return {
    sdk: sdk as unknown as SubRosaClient,
    getCalls: () => calls,
  };
}

async function runRecoveryLoop(diagnostics?: WatchDiagnosticHistory) {
  cleanUp();
  const fakeTime = createFakeTime(1_700_000_000_000);
  const store = new KeeperStore(TEST_STORE_PATH, undefined, fakeTime.clock);
  store.addRound("1", { lastStatus: "Cleared", contractId: "C1", network: "testnet" });
  const { sdk, getCalls } = createSettlingSdk(fakeTime.clock, ["fail", "succeed"]);

  await runWatchLoop({
    sdk,
    drand: {} as DrandClient,
    log: () => {},
    pollMs: 0,
    contractId: "C1",
    network: "testnet",
    store,
    settlementGuard: createSettlementGuard(fakeTime.clock),
    isStopping: () => getCalls() >= 2,
    time: fakeTime,
    owner: "diagnostics-test",
    diagnostics,
  });

  return { store, fakeTime };
}

describe("watch-loop attempt diagnostics", () => {
  it("records a failure followed by recovery on the same step (fake clock)", async () => {
    const history = new WatchDiagnosticHistory({ capacity: 10 });
    const { store } = await runRecoveryLoop(history);

    assert.equal(store.getRound("1")?.lastStatus, "Settled");
    assert.equal(store.getRound("1")?.retryCount, 0);

    const page = history.forRound("1");
    assert.equal(page.total, 2);
    assert.deepEqual(
      page.attempts.map((a: { outcome: WatchAttemptOutcome }) => a.outcome),
      ["success", "retryable_failure"],
    );
    assert.deepEqual(page.attempts.map((a) => a.step), ["settle", "settle"]);
    assert.ok(page.attempts.every((a) => a.roundId === "1"));
    assert.ok(page.attempts.every((a) => a.durationMs > 0));
    assert.ok(
      Date.parse(page.attempts[0].timestamp) >= Date.parse(page.attempts[1].timestamp),
    );
  });

  it("preserves retries and queue behavior when diagnostics are unavailable", async () => {
    const { store } = await runRecoveryLoop(undefined);
    assert.equal(store.getRound("1")?.lastStatus, "Settled");
    assert.equal(store.getRound("1")?.retryCount, 0);

    const broken = new WatchDiagnosticHistory();
    broken.record = () => {
      throw new Error("diagnostics unavailable");
    };
    const second = await runRecoveryLoop(broken);
    assert.equal(second.store.getRound("1")?.lastStatus, "Settled");
    assert.equal(second.store.getRound("1")?.retryCount, 0);
  });
});
