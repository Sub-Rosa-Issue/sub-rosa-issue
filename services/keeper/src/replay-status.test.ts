// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import {
  formatReplayReportJson,
  formatReplayReportText,
  replayStatusSnapshots,
  ReplayValidationError,
  type RecordedStatusSnapshot,
} from "./replay-status.js";
import { runReplayStatusCli } from "./replay-status-cli.js";

function snap(
  roundId: string,
  status: RecordedStatusSnapshot["status"],
  revealedCount: number | null,
  updatedAt: string,
  extra: Partial<RecordedStatusSnapshot> = {},
): RecordedStatusSnapshot {
  return { roundId, status, revealedCount, updatedAt, ...extra };
}

describe("replayStatusSnapshots", () => {
  it("keeps interleaved rounds separate and distinguishes expected waits from stalls", () => {
    const report = replayStatusSnapshots(
      [
        snap("1", "Revealing", 1, "2026-12-01T10:00:00.000Z"),
        snap("2", "Revealing", 0, "2026-12-01T10:00:00.000Z"),
        snap("1", "Revealing", 1, "2026-12-01T10:00:30.000Z"), // 30s -> expected wait
        snap("2", "Revealing", 0, "2026-12-01T10:02:00.000Z"), // 120s -> stall
        snap("1", "Revealing", 2, "2026-12-01T10:01:00.000Z"),
      ],
      { stallThresholdMs: 60_000 },
    );

    assert.equal(report.roundCount, 2);
    assert.equal(report.hasIssues, true);

    const r1 = report.rounds[0]!;
    assert.equal(r1.roundId, "1");
    assert.equal(r1.stallCount, 0);
    assert.deepEqual(
      r1.diagnostics.map((d) => d.code),
      ["EXPECTED_WAIT"],
    );

    const r2 = report.rounds[1]!;
    assert.equal(r2.roundId, "2");
    assert.equal(r2.stallCount, 1);
    assert.deepEqual(
      r2.diagnostics.map((d) => d.code),
      ["STALLED_REVEAL"],
    );
    assert.equal(r2.diagnostics[0]!.interval.durationMs, 120_000);
  });

  it("treats a fully revealed round as an expected wait, not a stall", () => {
    const replay = (revealedCount: number) =>
      replayStatusSnapshots(
        [
          snap("4", "Revealing", revealedCount, "2026-12-01T10:00:00.000Z", { bidderCount: 3 }),
          snap("4", "Revealing", revealedCount, "2026-12-01T10:05:00.000Z", { bidderCount: 3 }),
        ],
        { stallThresholdMs: 60_000 },
      );

    const complete = replay(3);
    assert.equal(complete.hasIssues, false);
    assert.equal(complete.rounds[0]!.stallCount, 0);
    assert.deepEqual(complete.diagnostics.map((d) => d.code), ["EXPECTED_WAIT"]);

    const oneMissing = replay(2);
    assert.equal(oneMissing.hasIssues, true);
    assert.deepEqual(oneMissing.diagnostics.map((d) => d.code), ["STALLED_REVEAL"]);
  });

  it("diagnoses missing observation, decreasing count, recovery, and terminal transition", () => {
    const report = replayStatusSnapshots(
      [
        snap("7", "Revealing", 2, "2026-12-01T12:00:00.000Z"),
        snap("7", "Revealing", null, "2026-12-01T12:00:30.000Z"), // missing
        snap("7", "Revealing", 1, "2026-12-01T12:01:00.000Z"), // decreased 2 -> 1
        snap("7", "Revealing", 3, "2026-12-01T12:01:30.000Z"), // recovered 1 -> 3
        snap("7", "Settled", 3, "2026-12-01T12:02:00.000Z"), // terminal transition
        snap("7", "Settled", 3, "2026-12-01T12:10:00.000Z"), // stayed terminal -> no stall
      ],
      { stallThresholdMs: 60_000 },
    );

    assert.equal(report.hasIssues, true);
    const r = report.rounds[0]!;
    assert.equal(r.missingCount, 1);
    assert.equal(r.decreaseCount, 1);
    assert.equal(r.recoveryCount, 1);
    assert.equal(r.stallCount, 0);
    assert.equal(r.terminalTransitioned, true);
    assert.deepEqual(
      r.diagnostics.map((d) => d.code),
      [
        "MISSING_OBSERVATION",
        "REVEAL_COUNT_DECREASED",
        "REVEAL_RECOVERED",
        "TERMINAL_TRANSITION",
      ],
    );

    const text = formatReplayReportText(report);
    assert.match(text, /\[MISSING_OBSERVATION\] round=7/);
    assert.match(text, /\[REVEAL_COUNT_DECREASED\] round=7/);
    assert.match(text, /\[REVEAL_RECOVERED\] round=7/);
    assert.match(text, /\[TERMINAL_TRANSITION\] round=7/);

    const json = JSON.parse(formatReplayReportJson(report));
    assert.equal(json.rounds[0].roundId, "7");
  });

  it("rejects non-monotonic timestamps per round", () => {
    assert.throws(
      () =>
        replayStatusSnapshots([
          snap("1", "Revealing", 1, "2026-12-01T10:05:00.000Z"),
          snap("1", "Revealing", 1, "2026-12-01T10:04:00.000Z"),
        ]),
      (e: unknown) =>
        e instanceof ReplayValidationError && e.code === "NON_MONOTONIC_TIMESTAMP",
    );
  });

  it("rejects mismatched contract identity and oversized input counts", () => {
    assert.throws(
      () =>
        replayStatusSnapshots([
          snap("1", "Open", 0, "2026-12-01T10:00:00.000Z", { contractId: "C1" }),
          snap("2", "Open", 0, "2026-12-01T10:00:01.000Z", { contractId: "C2" }),
        ]),
      (e: unknown) =>
        e instanceof ReplayValidationError && e.code === "IDENTITY_MISMATCH",
    );

    assert.throws(
      () =>
        replayStatusSnapshots(
          [
            snap("1", "Open", 0, "2026-12-01T10:00:00.000Z"),
            snap("1", "Open", 0, "2026-12-01T10:00:01.000Z"),
          ],
          { maxSnapshots: 1 },
        ),
      (e: unknown) =>
        e instanceof ReplayValidationError && e.code === "INPUT_TOO_LARGE",
    );
  });
});

describe("replay-status CLI", () => {
  it("runs offline with stable JSON and text output and enforces byte bounds", () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-rosa-replay-status-"));
    try {
      const okFile = join(dir, "ok.json");
      const stallFile = join(dir, "stall.json");

      writeFileSync(
        okFile,
        JSON.stringify({
          contractId: "CTEST",
          network: "testnet",
          snapshots: [
            snap("1", "Revealing", 0, "2026-12-01T10:00:00.000Z"),
            snap("1", "Revealing", 1, "2026-12-01T10:00:20.000Z"),
            snap("1", "Settled", 1, "2026-12-01T10:00:40.000Z"),
          ],
        }),
      );

      writeFileSync(
        stallFile,
        JSON.stringify([
          snap("3", "Revealing", 1, "2026-12-01T10:00:00.000Z"),
          snap("3", "Revealing", 1, "2026-12-01T10:03:00.000Z"),
        ]),
      );

      let out = "";
      let err = "";
      const okExit = runReplayStatusCli(["--input", okFile, "--json"], {
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      assert.equal(okExit, 0, err);
      assert.equal(JSON.parse(out).hasIssues, false);

      err = "";
      const tooBigExit = runReplayStatusCli(["--input", okFile, "--max-bytes", "10"], {
        stdout: () => {},
        stderr: (c) => { err += c; },
      });
      assert.equal(tooBigExit, 1);
      assert.match(err, /INPUT_TOO_LARGE/);

      const spawned = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/replay-status-cli.ts",
          "--input",
          stallFile,
          "--stall-ms",
          "60000",
        ],
        {
          cwd: new URL("..", import.meta.url),
          encoding: "utf8",
        },
      );
      assert.equal(spawned.status, 1);
      assert.match(spawned.stdout, /STALLED_REVEAL/);
      assert.match(spawned.stdout, /round=3/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
