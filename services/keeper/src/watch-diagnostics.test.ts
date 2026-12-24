// Copyright (c) 2026 Sub Rosa contributors
import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { createFakeTime } from "@sub-rosa/time";
import {
  DEFAULT_WATCH_ATTEMPTS_PAGE_SIZE,
  WatchDiagnosticHistory,
} from "./watch-diagnostics.js";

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
