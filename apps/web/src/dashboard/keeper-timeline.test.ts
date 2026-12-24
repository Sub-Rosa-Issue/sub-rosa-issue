// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildKeeperTimeline,
  expandedKeys,
  filterKeeperTimeline,
  initialExpansion,
  nextFocusIndex,
  toggleExpansion,
} from "./keeper-timeline";
import type { KeeperAction } from "./types";

const a = (timestamp: string, action: string, success: boolean, txHash?: string): KeeperAction => ({
  timestamp,
  action,
  success,
  ...(txHash === undefined ? {} : { txHash }),
});

// Newest first, as the dashboard data arrives.
const HISTORY: KeeperAction[] = [
  a("2026-06-01T10:05:00.000Z", "settle", true, "tx-settle-ok"),
  a("2026-06-01T10:04:00.000Z", "settle", false, "tx-settle-fail-2"),
  a("2026-06-01T10:03:00.000Z", "settle", false),
  a("2026-06-01T10:02:00.000Z", "clear", true, "tx-clear"),
  a("2026-06-01T10:01:00.000Z", "reveal agent-alpha", false, "tx-reveal-fail"),
];

test("groups consecutive attempts chronologically and keeps every timestamp, result and hash", () => {
  const groups = buildKeeperTimeline(HISTORY);
  assert.deepEqual(groups.map((g) => [g.action, g.status, g.attempts.length]), [
    ["reveal agent-alpha", "failed", 1],
    ["clear", "succeeded", 1],
    ["settle", "recovered", 3],
  ]);

  const settle = groups[2]!;
  assert.deepEqual(
    settle.attempts.map((x) => [x.attempt, x.timestamp, x.success, x.txHash]),
    [
      [1, "2026-06-01T10:03:00.000Z", false, null],
      [2, "2026-06-01T10:04:00.000Z", false, "tx-settle-fail-2"],
      [3, "2026-06-01T10:05:00.000Z", true, "tx-settle-ok"],
    ],
  );
  assert.equal(settle.failedCount, 2);
});

test("a missing transaction hash is explicit null, including an empty string", () => {
  const [group] = buildKeeperTimeline([a("2026-06-01T10:00:00Z", "x", true, "  ")]);
  assert.equal(group!.attempts[0]!.txHash, null);
});

test("identical timestamps keep the recorded order and are flagged", () => {
  const same = "2026-06-01T10:00:00.000Z";
  const groups = buildKeeperTimeline([
    a(same, "clear", true, "second"),
    a(same, "clear", false, "first"),
  ]);
  // Input is newest-first, but with equal times the recorded order decides.
  const attempts = groups[0]!.attempts;
  assert.deepEqual(attempts.map((x) => x.txHash), ["second", "first"]);
  assert.equal(attempts[0]!.sameTimeAsPrevious, false);
  assert.equal(attempts[1]!.sameTimeAsPrevious, true);
  assert.deepEqual(buildKeeperTimeline([a(same, "clear", true, "second"), a(same, "clear", false, "first")]), groups);
});

test("an unparseable timestamp is kept, labelled and sorted after dated entries", () => {
  const groups = buildKeeperTimeline([
    a("not-a-time", "settle", true),
    a("2026-06-01T10:00:00.000Z", "clear", true),
  ]);
  assert.deepEqual(groups.map((g) => g.action), ["clear", "settle"]);
  assert.equal(groups[1]!.attempts[0]!.timeKind, "invalid");
});

test("same action name separated by another action forms separate groups with distinct keys", () => {
  const groups = buildKeeperTimeline([
    a("2026-06-01T10:03:00Z", "settle", true),
    a("2026-06-01T10:02:00Z", "clear", true),
    a("2026-06-01T10:01:00Z", "settle", false),
  ]);
  assert.deepEqual(groups.map((g) => g.action), ["settle", "clear", "settle"]);
  assert.equal(new Set(groups.map((g) => g.key)).size, 3);
});

test("a group key does not change when a later attempt is appended", () => {
  const before = buildKeeperTimeline(HISTORY);
  const after = buildKeeperTimeline([a("2026-06-01T10:06:00.000Z", "settle", true, "tx-more"), ...HISTORY]);
  const keyOf = (groups: typeof before) => groups.find((g) => g.action === "settle")!.key;
  assert.equal(keyOf(after), keyOf(before));
  assert.equal(after.find((g) => g.action === "settle")!.attempts.length, 4);
});

test("failures-only keeps a recovered group whole, including its earlier failures", () => {
  const groups = buildKeeperTimeline(HISTORY);
  const failures = filterKeeperTimeline(groups, { query: "", failuresOnly: true });

  assert.deepEqual(failures.map((g) => g.action), ["reveal agent-alpha", "settle"]);
  const settle = failures.find((g) => g.action === "settle")!;
  assert.equal(settle.attempts.length, 3);
  assert.equal(settle.attempts.filter((x) => x.success).length, 1, "the recovery stays visible");
  assert.notEqual(settle.status, "failed");
});

test("search matches action names and transaction hashes, case-insensitively", () => {
  const groups = buildKeeperTimeline(HISTORY);
  const names = (query: string) =>
    filterKeeperTimeline(groups, { query, failuresOnly: false }).map((g) => g.action);

  assert.deepEqual(names("SETTLE"), ["settle"]);
  assert.deepEqual(names("tx-clear"), ["clear"]);
  assert.deepEqual(names("  "), ["reveal agent-alpha", "clear", "settle"]);
  assert.deepEqual(names("nothing"), []);
  assert.deepEqual(
    filterKeeperTimeline(groups, { query: "reveal", failuresOnly: true }).map((g) => g.action),
    ["reveal agent-alpha"],
  );
});

test("expansion is per round: it persists for the same round and is empty for another", () => {
  let state = initialExpansion("c:1");
  state = toggleExpansion(state, "c:1", "settle@x#0");
  assert.deepEqual([...expandedKeys(state, "c:1")], ["settle@x#0"]);

  // Another round with the same action names starts collapsed.
  assert.equal(expandedKeys(state, "c:2").size, 0);
  state = toggleExpansion(state, "c:2", "settle@x#0");
  assert.deepEqual([...expandedKeys(state, "c:2")], ["settle@x#0"]);
  assert.equal(expandedKeys(state, "c:1").size, 0, "the old round's keys are discarded");

  state = toggleExpansion(state, "c:2", "settle@x#0");
  assert.equal(expandedKeys(state, "c:2").size, 0);
});

test("keyboard navigation clamps at both ends", () => {
  assert.equal(nextFocusIndex("ArrowDown", 0, 3), 1);
  assert.equal(nextFocusIndex("ArrowDown", 2, 3), 2);
  assert.equal(nextFocusIndex("ArrowUp", 0, 3), 0);
  assert.equal(nextFocusIndex("ArrowUp", 2, 3), 1);
  assert.equal(nextFocusIndex("Home", 2, 3), 0);
  assert.equal(nextFocusIndex("End", 0, 3), 2);
  assert.equal(nextFocusIndex("End", 0, 0), -1);
});
