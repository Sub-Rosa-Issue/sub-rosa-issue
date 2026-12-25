// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDashboardSelection, serializeDashboardSelection } from "./selection";
import { clearRecentRounds, readRecentRounds, rememberRecentRound, RECENT_ROUNDS_LIMIT } from "./recent-rounds";

test("dashboard links round-trip only supported public parameters", () => {
  const hash = serializeDashboardSelection({
    roundId: 42,
    network: "Test SDF Network ; September 2015",
    contractId: "C".repeat(56),
    section: "bidder-progress",
  });
  assert.deepEqual(parseDashboardSelection(hash, "Test SDF Network ; September 2015", "C".repeat(56)), {
    roundId: 42,
    network: "Test SDF Network ; September 2015",
    contractId: "C".repeat(56),
    section: "bidder-progress",
  });
  assert.equal(parseDashboardSelection("#/dashboard?round=42&network=x&contract=C&endpoint=https://evil.invalid"), null);
});

test("recent rounds are scoped, bounded and never store payloads", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  for (let roundId = 1; roundId <= RECENT_ROUNDS_LIMIT + 2; roundId++) {
    rememberRecentRound(storage, "testnet", "C1", { roundId, section: "round-status" });
  }
  assert.equal(readRecentRounds(storage, "testnet", "C1").length, RECENT_ROUNDS_LIMIT);
  assert.equal(readRecentRounds(storage, "mainnet", "C1").length, 0);
  const stored = [...values.values()].join("");
  assert.equal(stored.includes("bidder"), false);
  clearRecentRounds(storage, "testnet", "C1");
  assert.equal(readRecentRounds(storage, "testnet", "C1").length, 0);
});
