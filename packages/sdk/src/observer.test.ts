import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createTransactionProgressObserver,
  observeTransactionProgress,
  type PublicTransactionReference,
  type TransactionStatusSnapshot,
} from "./observer.js";
import { SubRosaClientConfigError } from "./errors.js";

const REF: PublicTransactionReference = {
  hash: "deadbeef",
  networkPassphrase: "Test SDF Network ; September 2015",
  contractId: "CA7KSDEYJEPGZEB2ZROTLUWKQQ6GIRIQNGG6Z745MZ34QHP4UJPWODEX",
};

function scriptedClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

describe("TransactionProgressObserver", () => {
  it("waits through temporary absence until the transaction is visible", async () => {
    const clock = scriptedClock();
    const results: Array<TransactionStatusSnapshot | null> = [
      null,
      { phase: "absent", hash: REF.hash },
      { phase: "pending", hash: REF.hash },
      { phase: "success", hash: REF.hash, ledger: 42 },
    ];
    const seen: string[] = [];
    let calls = 0;
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => results[calls++] ?? null,
      intervalMs: 100,
      timeoutMs: 1_000,
      onProgress: (snapshot) => seen.push(snapshot.phase),
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "terminal");
    if (outcome.outcome === "terminal") {
      assert.equal(outcome.phase, "success");
      assert.equal(outcome.lastSnapshot.ledger, 42);
    }
    assert.deepEqual(seen, ["absent", "pending", "success"]);
    assert.equal(calls, 4);
  });

  it("handles delayed visibility with a null transport result", async () => {
    const clock = scriptedClock();
    let calls = 0;
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => {
        calls += 1;
        if (calls < 3) return undefined;
        if (calls === 3) return { phase: "pending", hash: REF.hash };
        return { phase: "failed", hash: REF.hash, detail: "rejected by contract" };
      },
      intervalMs: 250,
      timeoutMs: 2_000,
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "terminal");
    if (outcome.outcome === "terminal") {
      assert.equal(outcome.phase, "failed");
      assert.equal(outcome.lastSnapshot.detail, "rejected by contract");
    }
    assert.equal(calls, 4);
  });

  it("deduplicates repeated status notifications", async () => {
    const clock = scriptedClock();
    const statuses: TransactionStatusSnapshot[] = [
      { phase: "pending", hash: REF.hash },
      { phase: "pending", hash: REF.hash },
      { phase: "pending", hash: REF.hash, ledger: 10 },
      { phase: "pending", hash: REF.hash, ledger: 10 },
      { phase: "success", hash: REF.hash, ledger: 11 },
      { phase: "success", hash: REF.hash, ledger: 11 },
    ];
    let calls = 0;
    const progress: TransactionStatusSnapshot[] = [];
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => statuses[calls++] ?? statuses[statuses.length - 1],
      intervalMs: 100,
      timeoutMs: 5_000,
      onProgress: (snapshot) => progress.push(snapshot),
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "terminal");
    assert.deepEqual(
      progress.map((s) => `${s.phase}:${s.ledger ?? "-"}`),
      ["pending:-", "pending:10", "success:11"],
    );
  });

  it("treats an always-repeating terminal rejection as a terminal failure", async () => {
    const clock = scriptedClock();
    let calls = 0;
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => {
        calls += 1;
        return { phase: "failed", hash: REF.hash, detail: "tx_rejected" };
      },
      intervalMs: 100,
      timeoutMs: 5_000,
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "terminal");
    if (outcome.outcome === "terminal") {
      assert.equal(outcome.phase, "failed");
    }
    assert.equal(calls, 1);
  });

  it("returns a bounded timeout when the transaction never leaves pending", async () => {
    const clock = scriptedClock();
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => ({ phase: "pending", hash: REF.hash }),
      intervalMs: 300,
      timeoutMs: 1_000,
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "timeout");
    if (outcome.outcome === "timeout") {
      assert.equal(outcome.lastSnapshot?.phase, "pending");
      assert.equal(outcome.elapsedMs, 1_000);
    }
    assert.equal(clock.now(), 1_000);
  });

  it("retries transport errors and reports timeout with the last error", async () => {
    const clock = scriptedClock();
    let calls = 0;
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => {
        calls += 1;
        throw new Error("rpc unavailable");
      },
      intervalMs: 400,
      timeoutMs: 800,
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "timeout");
    if (outcome.outcome === "timeout") {
      assert.equal(outcome.lastError, "rpc unavailable");
      assert.equal(outcome.lastSnapshot, null);
      assert.equal(outcome.elapsedMs, 800);
    }
    assert.ok(calls >= 2);
  });

  it("supports cancellation with AbortSignal", async () => {
    const clock = scriptedClock();
    const controller = new AbortController();
    let calls = 0;
    const progress: string[] = [];
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async () => {
        calls += 1;
        if (calls === 2) controller.abort();
        return { phase: "pending", hash: REF.hash };
      },
      intervalMs: 100,
      timeoutMs: 5_000,
      signal: controller.signal,
      onProgress: (snapshot) => progress.push(snapshot.phase),
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "cancelled");
    if (outcome.outcome === "cancelled") {
      assert.equal(outcome.lastSnapshot?.phase, "pending");
    }
    assert.equal(calls, 2);
    assert.deepEqual(progress, ["pending"]);
  });

  it("supports cancellation through observer.cancel()", async () => {
    const clock = scriptedClock();
    const observer = createTransactionProgressObserver({
      reference: REF,
      transport: async () => {
        observer.cancel();
        return { phase: "pending", hash: REF.hash };
      },
      intervalMs: 100,
      timeoutMs: 5_000,
      _now: clock.now,
      _sleep: clock.sleep,
    });

    const outcome = await observer.observe();
    assert.equal(outcome.outcome, "cancelled");
  });

  it("never calls anything other than the read-only transport", async () => {
    const clock = scriptedClock();
    const calls: PublicTransactionReference[] = [];
    const outcome = await observeTransactionProgress({
      reference: REF,
      transport: async (reference) => {
        calls.push(reference);
        return { phase: "success", hash: reference.hash };
      },
      intervalMs: 100,
      timeoutMs: 5_000,
      _now: clock.now,
      _sleep: clock.sleep,
    });

    assert.equal(outcome.outcome, "terminal");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], REF);
  });

  it("validates configuration", () => {
    assert.throws(
      () =>
        createTransactionProgressObserver({
          reference: { hash: "  " },
          transport: async () => null,
        }),
      SubRosaClientConfigError,
    );
    assert.throws(
      () =>
        createTransactionProgressObserver({
          reference: REF,
          transport: undefined as never,
        }),
      SubRosaClientConfigError,
    );
    assert.throws(
      () =>
        createTransactionProgressObserver({
          reference: REF,
          transport: async () => null,
          intervalMs: 0,
        }),
      SubRosaClientConfigError,
    );
    assert.throws(
      () =>
        createTransactionProgressObserver({
          reference: REF,
          transport: async () => null,
          timeoutMs: Number.POSITIVE_INFINITY,
        }),
      SubRosaClientConfigError,
    );
  });
});
