// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEMO_TRACE } from "./demo-trace.generated";
import type { DemoTrace } from "./trace";
import {
  compareDemoTraces,
  DemoTraceFixtureError,
  MAX_DEMO_TRACE_FIXTURE_BYTES,
  parseDemoTraceFixtureJson,
  readDemoTraceFixtureFile,
} from "./trace-compare";

function cloneTrace(): DemoTrace {
  return structuredClone(DEMO_TRACE) as unknown as DemoTrace;
}

test("unchanged traces compare equal", () => {
  const comparison = compareDemoTraces(cloneTrace(), cloneTrace());

  assert.equal(comparison.equal, true);
  assert.deepEqual(comparison.differences, []);
  assert.deepEqual(comparison.summary, { timing: 0, missing: 0, outcome: 0 });
  assert.equal(
    comparison.alignedLifecycle.length,
    DEMO_TRACE.lifecycle.length,
    "every lifecycle event is aligned",
  );
});

test("reordered events are reported as timing differences", () => {
  const left = cloneTrace();
  const right = cloneTrace();
  [right.lifecycle[1], right.lifecycle[2]] = [
    right.lifecycle[2]!,
    right.lifecycle[1]!,
  ];

  const comparison = compareDemoTraces(left, right);

  assert.equal(comparison.equal, false);
  assert.ok(comparison.groups.timing.length >= 2);
  assert.equal(comparison.groups.missing.length, 0);
  assert.equal(comparison.groups.outcome.length, 0);
  assert.ok(
    comparison.groups.timing.every((difference) => difference.code === "lifecycle_order"),
  );
});

test("repeated phases align by occurrence instead of position", () => {
  const left = cloneTrace();
  const right = cloneTrace();

  const repeated = (trace: DemoTrace, detail: string) => {
    const commit = trace.lifecycle.find((event) => event.phase === "commit");
    assert.ok(commit);
    trace.lifecycle.splice(2, 0, {
      ...commit,
      label: "Agents commit again",
      detail,
    });
  };

  repeated(left, "second commit accepted");
  repeated(right, "second commit rejected");

  const comparison = compareDemoTraces(left, right);

  assert.equal(comparison.equal, false);
  assert.equal(comparison.groups.missing.length, 0);
  assert.equal(comparison.groups.timing.length, 0);
  assert.equal(comparison.groups.outcome.length, 1);
  assert.equal(comparison.groups.outcome[0]!.path, "lifecycle.commit#1.detail");

  const commitOccurrences = comparison.alignedLifecycle
    .filter((event) => event.phase === "commit")
    .map((event) => event.occurrence);
  assert.deepEqual(commitOccurrences, [0, 1]);
});

test("a missing lifecycle event is grouped under missing", () => {
  const left = cloneTrace();
  const right = cloneTrace();
  right.lifecycle = right.lifecycle.filter((event) => event.phase !== "wait_r");

  const comparison = compareDemoTraces(left, right);

  assert.equal(comparison.equal, false);
  assert.equal(comparison.groups.missing.length, 1);
  assert.equal(comparison.groups.missing[0]!.code, "event_missing_on_right");
  assert.equal(comparison.groups.missing[0]!.path, "lifecycle.wait_r#0");
});

test("auction outcome differences are grouped under outcome", () => {
  const left = cloneTrace();
  const right = cloneTrace();
  right.meta.roundStatus = "Revealing";
  right.keeper.clearWinner = "agent-beta";
  right.settlement.operatorReceivedUsdc = 459.34;
  right.bidders[0]!.bidUsdc = 650;

  const comparison = compareDemoTraces(left, right);

  assert.equal(comparison.equal, false);
  assert.equal(comparison.groups.missing.length, 0);
  assert.equal(comparison.groups.timing.length, 0);
  const codes = comparison.groups.outcome.map((difference) => difference.code);
  assert.ok(codes.includes("round_status"));
  assert.ok(codes.includes("clear_winner"));
  assert.ok(codes.includes("settlement_operator"));
  assert.ok(codes.includes("bidder_bid"));
});

test("a missing bidder is grouped under missing", () => {
  const left = cloneTrace();
  const right = cloneTrace();
  const removed = right.bidders.pop();
  assert.ok(removed);

  const comparison = compareDemoTraces(left, right);

  assert.equal(comparison.groups.missing.length, 1);
  assert.equal(comparison.groups.missing[0]!.code, "bidder_missing_on_right");
  assert.match(comparison.groups.missing[0]!.message, new RegExp(removed.label));
});

test("invalid fixtures are rejected with the schema paths", () => {
  const invalid = cloneTrace() as unknown as { meta: { contractId?: string } };
  delete invalid.meta.contractId;

  assert.throws(
    () => parseDemoTraceFixtureJson(JSON.stringify(invalid)),
    (error: unknown) => {
      assert.ok(error instanceof DemoTraceFixtureError);
      assert.equal(error.code, "invalid_schema");
      assert.ok(error.issues.some((issue) => issue.includes("meta.contractId")));
      return true;
    },
  );
});

test("malformed JSON and oversized fixtures are rejected", async () => {
  assert.throws(
    () => parseDemoTraceFixtureJson("{"),
    (error: unknown) => {
      assert.ok(error instanceof DemoTraceFixtureError);
      assert.equal(error.code, "invalid_json");
      return true;
    },
  );

  const oversized = new Blob(["x".repeat(MAX_DEMO_TRACE_FIXTURE_BYTES + 1)]);
  await assert.rejects(
    readDemoTraceFixtureFile(oversized),
    (error: unknown) => {
      assert.ok(error instanceof DemoTraceFixtureError);
      assert.equal(error.code, "too_large");
      return true;
    },
  );
});

test("a bounded local blob is validated without network access", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (() => {
    fetchCalls += 1;
    throw new Error("network access is not allowed");
  }) as typeof fetch;

  try {
    const blob = new Blob([JSON.stringify(DEMO_TRACE)], {
      type: "application/json",
    });
    const trace = await readDemoTraceFixtureFile(blob);
    assert.equal(trace.meta.contractId, DEMO_TRACE.meta.contractId);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
