// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import { DASHBOARD_FIXTURE } from "./fixture";
import type { DashboardData } from "./types";
import {
  DashboardSnapshotImportError,
  MAX_DASHBOARD_SNAPSHOT_BYTES,
  maskSealedDashboardValues,
  parseDashboardSnapshotJson,
  readDashboardSnapshotFile,
} from "./snapshot-import";

function sealedRoundSnapshot(): DashboardData {
  const snapshot = structuredClone(DASHBOARD_FIXTURE);
  snapshot.meta.roundId = 42;
  snapshot.round.status = "Open";
  snapshot.round.winner =
    "GAKZTF6HNE2CKUDFQUO5F2XNGWXSG3QI3NO7DXFMRAVIQKEO6NIJT7NQ";
  snapshot.round.winningBid = 700;
  snapshot.bidders = snapshot.bidders.map((bidder) => ({
    ...bidder,
    revealed: false,
    valid: true,
    bidUsdc: 700,
  }));
  return snapshot;
}

test("a settled snapshot passes through unchanged", () => {
  const parsed = parseDashboardSnapshotJson(JSON.stringify(DASHBOARD_FIXTURE));
  assert.deepEqual(parsed, DASHBOARD_FIXTURE);
});

test("a valid sealed round hides bid values, winner, and settlement", () => {
  const sealed = sealedRoundSnapshot();
  const parsed = parseDashboardSnapshotJson(JSON.stringify(sealed));

  assert.equal(parsed.round.status, "Open");
  assert.equal(parsed.round.winner, null);
  assert.equal(parsed.round.winningBid, null);
  assert.equal(parsed.settlement, null);

  parsed.bidders.forEach((bidder, index) => {
    assert.equal(bidder.bidUsdc, null, "sealed bid value must stay hidden");
    assert.equal(bidder.valid, null, "unrevealed validity must stay hidden");
    assert.equal(
      bidder.escrowUsdc,
      sealed.bidders[index]!.escrowUsdc,
      "public escrow remains visible",
    );
  });
});

test("masking preserves revealed bidders in a partially revealed round", () => {
  const snapshot = sealedRoundSnapshot();
  snapshot.round.status = "Revealing";
  snapshot.bidders[0].revealed = true;
  snapshot.bidders[0].bidUsdc = 700;

  const masked = maskSealedDashboardValues(snapshot);

  assert.equal(masked.round.winner, null);
  assert.equal(masked.bidders[0].bidUsdc, 700);
  assert.equal(masked.bidders[1].bidUsdc, null);
});

test("malformed JSON is rejected with a clear code", () => {
  assert.throws(
    () => parseDashboardSnapshotJson("{not json"),
    (error: unknown) => {
      assert.ok(error instanceof DashboardSnapshotImportError);
      assert.equal(error.code, "invalid_json");
      assert.match(error.message, /not valid JSON/);
      return true;
    },
  );
});

test("an invalid dashboard schema reports the offending paths", () => {
  const invalid = structuredClone(DASHBOARD_FIXTURE) as unknown as {
    meta: { contractId?: string };
  };
  delete invalid.meta.contractId;

  assert.throws(
    () => parseDashboardSnapshotJson(JSON.stringify(invalid)),
    (error: unknown) => {
      assert.ok(error instanceof DashboardSnapshotImportError);
      assert.equal(error.code, "invalid_schema");
      assert.ok(
        error.issues.some((issue) => issue.includes("meta.contractId")),
        "validator issue paths must be surfaced",
      );
      return true;
    },
  );
});

test("oversized snapshots are rejected before parsing", async () => {
  const oversized = new Blob(["x".repeat(MAX_DASHBOARD_SNAPSHOT_BYTES + 1)]);

  await assert.rejects(
    readDashboardSnapshotFile(oversized),
    (error: unknown) => {
      assert.ok(error instanceof DashboardSnapshotImportError);
      assert.equal(error.code, "too_large");
      return true;
    },
  );
});

test("a bounded local blob is read through the validator", async () => {
  const blob = new Blob([JSON.stringify(DASHBOARD_FIXTURE)], {
    type: "application/json",
  });
  const parsed = await readDashboardSnapshotFile(blob);
  assert.deepEqual(parsed, DASHBOARD_FIXTURE);
});
