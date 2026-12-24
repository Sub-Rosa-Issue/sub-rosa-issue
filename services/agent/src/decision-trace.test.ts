// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BIDDER_STAGE_ORDER,
  PUBLIC_DECISION_TRACE_VERSION,
  DecisionTraceError,
  assertNoPrivateFields,
  assertPublicDecisionTrace,
  convertRecordedBidderRun,
  parseRecordedBidderRun,
} from "./decision-trace.js";
import { convertDecisionTraceFile } from "./convert-decision-trace.js";

const FIXTURE = fileURLToPath(
  new URL("../fixtures/recorded-bidder-run.json", import.meta.url),
);

function recorded(overrides: Record<string, unknown> = {}) {
  return {
    version: "subrosa-bidder-run/v1",
    runId: "run-1",
    bidder: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    roundId: 7,
    recordedAt: "2026-06-01T17:00:00.000Z",
    stages: [
      { stage: "mandate", status: "completed", at: "2026-06-01T17:00:00.100Z" },
      { stage: "round", status: "completed", at: "2026-06-01T17:00:00.200Z" },
    ],
    ...overrides,
  };
}

test("full recorded run becomes a versioned, ordered public trace", () => {
  const trace = convertRecordedBidderRun(
    JSON.parse(readFileSync(FIXTURE, "utf8")),
  );
  assert.equal(trace.version, PUBLIC_DECISION_TRACE_VERSION);
  assert.deepEqual(trace.events.map((event) => event.stage), [...BIDDER_STAGE_ORDER]);
  assert.deepEqual(trace.events.map((event) => event.seq), [0, 1, 2, 3, 4]);
  assert.ok(trace.events.every((event) => event.version === 1));
  assert.deepEqual(trace.counts, {
    completed: 5,
    skipped: 0,
    incomplete: 0,
    failed: 0,
  });
  assert.deepEqual(trace.events[2]!.details, {
    model: "subrosa-appraisal/v1",
    fairValue: 121.42,
    suggestedMaxBid: 115.35,
    confidence: 1,
    inputsHash: "ebbf2b155420d547f8630be982a1f87a11ab0bc3b183cbf57a1c1281779b3c14",
  });
  const serialized = JSON.stringify(trace);
  assert.doesNotMatch(serialized, /SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/);
  assert.doesNotMatch(serialized, /attributes|quality|ciphertext|auditorBlob|nonce|itemRef/);
  assert.doesNotMatch(serialized, /BEGIN AGE ENCRYPTED FILE/);
});

test("partial runs mark unrecorded later stages as skipped and started stages incomplete", () => {
  const trace = convertRecordedBidderRun(
    recorded({
      stages: [
        { stage: "mandate", status: "completed" },
        { stage: "round", status: "completed" },
        { stage: "appraisal", status: "started" },
      ],
    }),
  );
  assert.deepEqual(
    trace.events.map((event) => event.status),
    ["completed", "completed", "incomplete", "skipped", "skipped"],
  );
  assert.equal(trace.events[2]!.reason, undefined);
  assert.equal(trace.events[3]!.reason, "not_reached");
  assert.equal(trace.events[4]!.reason, "not_reached");
  assert.deepEqual(trace.counts, {
    completed: 2,
    skipped: 2,
    incomplete: 1,
    failed: 0,
  });
});

test("explicit skips, pending stages, and failures are represented separately", () => {
  const skipped = convertRecordedBidderRun(
    recorded({
      stages: [
        { stage: "mandate", status: "completed" },
        { stage: "round", status: "skipped" },
      ],
    }),
  );
  assert.deepEqual(
    skipped.events.map((event) => event.status),
    ["completed", "skipped", "skipped", "skipped", "skipped"],
  );
  assert.equal(skipped.events[1]!.reason, undefined);

  const failed = convertRecordedBidderRun(
    recorded({
      stages: [
        { stage: "mandate", status: "completed" },
        { stage: "round", status: "failed", details: { errorCode: "RoundNotOpen" } },
      ],
    }),
  );
  assert.deepEqual(
    failed.events.map((event) => event.status),
    ["completed", "failed", "skipped", "skipped", "skipped"],
  );
  assert.deepEqual(failed.events[1]!.details, { errorCode: "RoundNotOpen" });

  const pending = convertRecordedBidderRun(
    recorded({
      stages: [
        { stage: "mandate", status: "completed" },
        { stage: "round", status: "pending" },
      ],
    }),
  );
  assert.equal(pending.events[1]!.status, "incomplete");
});

test("repeated stages are rejected", () => {
  assert.throws(
    () =>
      convertRecordedBidderRun(
        recorded({
          stages: [
            { stage: "mandate", status: "completed" },
            { stage: "mandate", status: "completed" },
          ],
        }),
      ),
    (error: unknown) =>
      error instanceof DecisionTraceError && /repeated stage/.test(error.message),
  );
});

test("out-of-order, gapped, and post-terminal stages are rejected", () => {
  for (const stages of [
    [{ stage: "round", status: "completed" }],
    [
      { stage: "mandate", status: "completed" },
      { stage: "appraisal", status: "completed" },
    ],
    [
      { stage: "mandate", status: "completed" },
      { stage: "round", status: "failed" },
      { stage: "appraisal", status: "completed" },
    ],
  ]) {
    assert.throws(() => convertRecordedBidderRun(recorded({ stages })), DecisionTraceError);
  }
});

test("private input fields and artifacts never reach the public trace", () => {
  const trace = convertRecordedBidderRun(
    recorded({
      sessionSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      inputs: { attributes: { quality: 80 } },
      artifacts: { auditorBlob: "deadbeef" },
      stages: [
        {
          stage: "mandate",
          status: "completed",
          details: {
            contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
            sessionSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            attributes: { quality: 80 },
            principal: { nested: "GCCC" },
          },
        },
      ],
    }),
  );
  assert.deepEqual(trace.events[0]!.details, {
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  });
  assert.doesNotMatch(JSON.stringify(trace), /SAAAAAAAA|deadbeef|quality/);
  assertNoPrivateFields(trace);
});

test("generated output validation rejects tampering and private fields", () => {
  const trace = convertRecordedBidderRun(recorded());
  assert.doesNotThrow(() => assertPublicDecisionTrace(trace));

  const outOfOrder = structuredClone(trace) as unknown as {
    events: Array<{ seq: number }>;
  };
  outOfOrder.events[0]!.seq = 1;
  assert.throws(() => assertPublicDecisionTrace(outOfOrder), /ordered by seq/);

  const extraDetail = structuredClone(trace) as unknown as {
    events: Array<{ details: Record<string, unknown> }>;
  };
  extraDetail.events[0]!.details.sessionSecret = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  assert.throws(() => assertPublicDecisionTrace(extraDetail), DecisionTraceError);

  const wrongCounts = structuredClone(trace) as unknown as {
    counts: { completed: number };
  };
  wrongCounts.counts.completed = 99;
  assert.throws(() => assertPublicDecisionTrace(wrongCounts), /counts/);
});

test("recorded input validation rejects unsupported versions and bad metadata", () => {
  assert.throws(() => parseRecordedBidderRun(null), DecisionTraceError);
  assert.throws(
    () => parseRecordedBidderRun(recorded({ version: "v0" })),
    /unsupported recorded bidder run version/,
  );
  assert.throws(() => parseRecordedBidderRun(recorded({ runId: "" })), /runId/);
  assert.throws(() => parseRecordedBidderRun(recorded({ roundId: -1 })), /roundId/);
  assert.throws(() => parseRecordedBidderRun(recorded({ recordedAt: "soon" })), /recordedAt/);
});

test("local conversion command validates output and makes no network calls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "subrosa-trace-"));
  const input = join(directory, "recorded.json");
  const output = join(directory, "public.json");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("conversion must not use the network");
  }) as typeof fetch;
  try {
    await writeFile(input, await readFile(FIXTURE));
    const result = await convertDecisionTraceFile(input, output);
    const written = JSON.parse(await readFile(output, "utf8"));
    assert.deepEqual(written, result.trace);
    assert.equal(calls, 0);
    assert.equal(written.events.length, 5);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});
