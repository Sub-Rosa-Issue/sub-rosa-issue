// Copyright (c) 2026 Sub Rosa contributors
import { describe, it } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";

import { KeeperStore } from "./store.js";
import { KeeperQueue, inspectStoredRound, classifyRoundQueueMembership } from "./queue.js";

describe("classifyRoundQueueMembership", () => {
  const TEST_STORE_PATH = path.join(process.cwd(), ".test-keeper-classify-store.json");

  function cleanUp() {
    if (fs.existsSync(TEST_STORE_PATH)) {
      fs.unlinkSync(TEST_STORE_PATH);
    }
  }

  it("reports NOT_FOUND for a round with no persisted record", () => {
    cleanUp();
    const store = new KeeperStore(TEST_STORE_PATH);
    const queue = new KeeperQueue(store, { contractId: "C1", network: "N1" });

    const result = classifyRoundQueueMembership(store, queue, "1", { contractId: "C1", network: "N1" });

    assert.strictEqual(result.reason, "NOT_FOUND");
    assert.strictEqual(result.queued, false);
    assert.strictEqual(result.persistedStatus, undefined);
    cleanUp();
  });

  it("reports TERMINAL for a settled/voided round even though it still exists", () => {
    cleanUp();
    const store = new KeeperStore(TEST_STORE_PATH);
    store.addRound("2", { lastStatus: "Settled", contractId: "C1", network: "N1" });
    const queue = new KeeperQueue(store, { contractId: "C1", network: "N1" });

    const result = classifyRoundQueueMembership(store, queue, "2", { contractId: "C1", network: "N1" });

    assert.strictEqual(result.reason, "TERMINAL");
    assert.strictEqual(result.queued, queue.isQueued("2"));
    assert.strictEqual(queue.isQueued("2"), false);
    cleanUp();
  });

  it("reports WRONG_CONTRACT and WRONG_NETWORK for scope mismatches, and keeps them out of the queue", () => {
    cleanUp();
    const store = new KeeperStore(TEST_STORE_PATH);
    store.addRound("3", { lastStatus: "Open", contractId: "C-OTHER", network: "N1" });
    store.addRound("4", { lastStatus: "Open", contractId: "C1", network: "N-OTHER" });
    const queue = new KeeperQueue(store, { contractId: "C1", network: "N1" });

    const wrongContract = classifyRoundQueueMembership(store, queue, "3", { contractId: "C1", network: "N1" });
    const wrongNetwork = classifyRoundQueueMembership(store, queue, "4", { contractId: "C1", network: "N1" });

    assert.strictEqual(wrongContract.reason, "WRONG_CONTRACT");
    assert.strictEqual(wrongContract.queued, false);
    assert.strictEqual(queue.isQueued("3"), false);

    assert.strictEqual(wrongNetwork.reason, "WRONG_NETWORK");
    assert.strictEqual(wrongNetwork.queued, false);
    assert.strictEqual(queue.isQueued("4"), false);
    cleanUp();
  });

  it("reports IN_FLIGHT for a round currently claimed by the watch loop", () => {
    cleanUp();
    const store = new KeeperStore(TEST_STORE_PATH);
    store.addRound("5", { lastStatus: "Open", contractId: "C1", network: "N1" });
    const queue = new KeeperQueue(store, { contractId: "C1", network: "N1" });

    const claimed = queue.claim();
    assert.ok(claimed);
    assert.strictEqual(claimed!.roundId, "5");

    const result = classifyRoundQueueMembership(store, queue, "5", { contractId: "C1", network: "N1" });

    assert.strictEqual(result.reason, "IN_FLIGHT");
    assert.strictEqual(result.queued, false);
    assert.strictEqual(queue.isInFlight("5"), true);
    cleanUp();
  });

  it("inspecting the store reports a round another watcher has in flight", () => {
    cleanUp();
    const scope = { contractId: "C1", network: "N1" };
    const watcherStore = new KeeperStore(TEST_STORE_PATH);
    watcherStore.addRound("8", { lastStatus: "Open", ...scope });
    new KeeperQueue(watcherStore, scope).claim();

    const store = new KeeperStore(TEST_STORE_PATH);
    const result = inspectStoredRound(store, "8", scope);
    assert.strictEqual(result.reason, "IN_FLIGHT");
    assert.strictEqual(result.queued, false);

    // A restarted watcher still recovers the round it left in flight.
    assert.strictEqual(new KeeperQueue(store, scope).isQueued("8"), true);
    cleanUp();
  });

  it("reports ACTIVE for a round actually sitting in the queue", () => {
    cleanUp();
    const store = new KeeperStore(TEST_STORE_PATH);
    store.addRound("6", { lastStatus: "Open", contractId: "C1", network: "N1" });
    const queue = new KeeperQueue(store, { contractId: "C1", network: "N1" });

    const result = classifyRoundQueueMembership(store, queue, "6", { contractId: "C1", network: "N1" });

    assert.strictEqual(result.reason, "ACTIVE");
    assert.strictEqual(result.queued, true);
    assert.strictEqual(queue.isQueued("6"), true);
    cleanUp();
  });

  it("KeeperQueue#inspect never mutates queue membership", () => {
    cleanUp();
    const store = new KeeperStore(TEST_STORE_PATH);
    store.addRound("7", { lastStatus: "Open", contractId: "C1", network: "N1" });
    const queue = new KeeperQueue(store, { contractId: "C1", network: "N1" });

    assert.strictEqual(queue.isQueued("7"), true);
    const before = queue.getQueuedRounds().length;

    const result = queue.inspect("7");
    assert.strictEqual(result.reason, "ACTIVE");

    assert.strictEqual(queue.isQueued("7"), true);
    assert.strictEqual(queue.getQueuedRounds().length, before);
    cleanUp();
  });
});
