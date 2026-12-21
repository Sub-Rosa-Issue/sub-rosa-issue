// Copyright (c) 2026 Sub Rosa contributors
// queue-repair.test.ts — dry-run queue repair planner (issue #741).
//
// The planner and its CLI are read-only: these tests pin duplicate,
// invalid, and conflicting classification, ambiguous records being
// excluded from automatic proposals, bounded input, deterministic repeat
// plans, and the input file staying byte identical (hash-checked,
// including for corrupt input the store loader would have renamed).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { planQueueRepair, type QueueRepairPlan } from "./queue-repair.js";

const validRound = (roundId: string, extra: object = {}) => ({
  roundId,
  contractId: "CTEST",
  network: "Test SDF Network ; September 2015",
  lastStatus: "Open",
  retryCount: 0,
  ...extra,
});

const actionsFor = (plan: QueueRepairPlan, roundId: string) =>
  plan.actions.filter((a) => a.target.roundId === roundId);

test("identical duplicates keep the canonical copy and drop the rest automatically", () => {
  const input = JSON.stringify({
    rounds: {
      "01": validRound("1"),
      "1": validRound("1"),
      "2": validRound("2", { lastStatus: "Settled", queueStatus: "terminal" }),
    },
    leases: {},
  });
  const plan = planQueueRepair(input);

  assert.equal(plan.input.format, "store");
  assert.equal(plan.input.entriesExamined, 3);
  const [keep, drop] = actionsFor(plan, "1");
  assert.equal(keep!.action, "keep");
  assert.equal(keep!.target.key, "1");
  assert.equal(keep!.automatic, true);
  assert.equal(drop!.action, "drop-duplicate");
  assert.equal(drop!.target.key, "01");
  assert.equal(drop!.classification, "duplicate");
  assert.equal(drop!.automatic, true);
  assert.match(drop!.reasons.join(" "), /identical duplicate/);
  assert.equal(plan.summary.dropDuplicate, 1);
  assert.equal(plan.summary.needsManualReview, false);
  assert.equal(plan.summary.hasProposals, true);
  // Deterministic order: round 1 keep, round 1 drop, round 2 keep.
  assert.deepEqual(
    plan.actions.map((a) => [a.sequence, a.target.key, a.action]),
    [
      [1, "1", "keep"],
      [2, "01", "drop-duplicate"],
      [3, "2", "keep"],
    ],
  );
});

test("repeat runs and shuffled key order produce the same plan", () => {
  const a = JSON.stringify({
    rounds: { "2": validRound("2"), "01": validRound("1"), "1": validRound("1") },
    leases: {},
  });
  const b = JSON.stringify({
    leases: {},
    rounds: { "1": validRound("1"), "2": validRound("2"), "01": validRound("1") },
  });
  assert.deepEqual(planQueueRepair(a), planQueueRepair(a));
  assert.deepEqual(planQueueRepair(a).actions, planQueueRepair(b).actions);
  assert.deepEqual(planQueueRepair(a).summary, planQueueRepair(b).summary);
});

test("conflicting duplicates are all manual-review and never automatic", () => {
  const plan = planQueueRepair(
    JSON.stringify({
      rounds: {
        "1": validRound("1", { lastStatus: "Open" }),
        "01": validRound("1", { lastStatus: "Settled", retryCount: 2 }),
        "2": validRound("2"),
      },
    }),
  );
  const group = actionsFor(plan, "1");
  assert.equal(group.length, 2);
  for (const action of group) {
    assert.equal(action.action, "manual-review");
    assert.equal(action.automatic, false);
    assert.equal(action.classification, "conflicting");
    assert.match(action.reasons.join(" "), /disagree on: lastStatus, retryCount/);
  }
  assert.equal(actionsFor(plan, "2")[0]!.action, "keep");
  assert.equal(plan.summary.needsManualReview, true);
  assert.equal(plan.summary.keep, 1);
  assert.equal(plan.summary.dropDuplicate, 0);
});

test("invalid entries are quarantined; unrecognized values go to manual review", () => {
  const plan = planQueueRepair(
    JSON.stringify({
      rounds: {
        "1": "not-an-object",
        "2": { roundId: "2", retryCount: 0 },
        "3": validRound("3", { retryCount: -1 }),
        "x": { roundId: "nope", lastStatus: "Open", retryCount: 0 },
        "4": validRound("4", { lastStatus: "Exploded" }),
        "5": validRound("5"),
      },
    }),
  );
  const byKey = new Map(plan.actions.map((a) => [a.target.key, a]));
  for (const key of ["1", "2", "3", "x"]) {
    assert.equal(byKey.get(key)!.action, "quarantine", key);
    assert.equal(byKey.get(key)!.automatic, true, key);
    assert.equal(byKey.get(key)!.classification, "invalid", key);
  }
  assert.match(byKey.get("2")!.reasons.join(" "), /lastStatus/);
  assert.match(byKey.get("3")!.reasons.join(" "), /retryCount/);
  // An unknown status might be a newer keeper's value: ambiguous, not garbage.
  assert.equal(byKey.get("4")!.action, "manual-review");
  assert.equal(byKey.get("4")!.automatic, false);
  assert.equal(byKey.get("5")!.action, "keep");
});

test("key/id mismatch and terminal-but-queued records are conflicting", () => {
  const plan = planQueueRepair(
    JSON.stringify({
      rounds: {
        "7": validRound("8"),
        "9": validRound("9", { lastStatus: "Voided", queueStatus: "queued" }),
      },
    }),
  );
  for (const action of plan.actions) {
    assert.equal(action.action, "manual-review");
    assert.equal(action.automatic, false);
    assert.equal(action.classification, "conflicting");
  }
  assert.match(plan.actions[0]!.reasons.join(" "), /different rounds/);
  assert.match(plan.actions[1]!.reasons.join(" "), /terminal but queueStatus is queued/);
});

test("corrupt, empty, and non-queue input", () => {
  const corrupt = planQueueRepair("{not json");
  assert.equal(corrupt.input.format, "corrupt");
  assert.equal(corrupt.actions.length, 1);
  assert.equal(corrupt.actions[0]!.target.kind, "file");
  assert.equal(corrupt.actions[0]!.action, "manual-review");
  assert.equal(corrupt.actions[0]!.automatic, false);
  assert.equal(corrupt.summary.needsManualReview, true);

  for (const empty of ["", "  \n", "{}"]) {
    const plan = planQueueRepair(empty);
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.summary.hasProposals, false);
  }

  const notQueue = planQueueRepair(JSON.stringify({ leases: {} }));
  assert.equal(notQueue.input.format, "invalid");
  assert.equal(notQueue.actions[0]!.action, "manual-review");

  const arrayForm = planQueueRepair(
    JSON.stringify({ rounds: [validRound("1"), validRound("1")] }),
  );
  assert.deepEqual(
    arrayForm.actions.map((a) => a.action),
    ["keep", "drop-duplicate"],
  );
  assert.match(arrayForm.warnings.join(" "), /rounds is an array/);
});

test("literal duplicate JSON keys make the affected record ambiguous", () => {
  const text =
    '{"rounds":{"1":' +
    JSON.stringify(validRound("1")) +
    ',"1":' +
    JSON.stringify(validRound("1")) +
    ',"2":' +
    JSON.stringify(validRound("2")) +
    "}}";
  const plan = planQueueRepair(text);
  const [dup] = actionsFor(plan, "1");
  assert.equal(dup!.action, "manual-review");
  assert.equal(dup!.automatic, false);
  assert.match(dup!.reasons.join(" "), /appears more than once/);
  assert.equal(actionsFor(plan, "2")[0]!.action, "keep");
});

test("overlapping leases from different owners conflict; distinct scopes keep", () => {
  const lease = (owner: string, contractId?: string) => ({
    owner,
    roundId: "1",
    ...(contractId ? { contractId } : {}),
    expiresAtMs: 1_900_000_000_000,
  });
  const conflicting = planQueueRepair(
    JSON.stringify({
      rounds: { "1": validRound("1") },
      leases: {
        "CTEST|*|1": lease("worker-a", "CTEST"),
        "*|*|1": lease("worker-b"),
      },
    }),
  );
  const leaseActions = conflicting.actions.filter((a) => a.target.kind === "lease");
  assert.equal(leaseActions.length, 2);
  for (const action of leaseActions) {
    assert.equal(action.action, "manual-review");
    assert.equal(action.automatic, false);
    assert.match(action.reasons.join(" "), /different owners/);
  }
  assert.equal(actionsFor(conflicting, "1")[0]!.action, "keep");

  const distinct = planQueueRepair(
    JSON.stringify({
      rounds: { "1": validRound("1") },
      leases: {
        "CA|*|1": lease("worker-a", "CA"),
        "CB|*|1": lease("worker-b", "CB"),
      },
    }),
  );
  assert.deepEqual(
    distinct.actions.map((a) => a.action),
    ["keep", "keep", "keep"],
  );
  assert.equal(distinct.summary.hasProposals, false);
});

test("orphan leases conflict; expired leases quarantine only with a clock reading", () => {
  const input = JSON.stringify({
    rounds: { "1": validRound("1") },
    leases: {
      "CTEST|*|1": {
        owner: "worker-a",
        roundId: "1",
        contractId: "CTEST",
        expiresAtMs: 1000,
      },
      "CTEST|*|99": {
        owner: "worker-a",
        roundId: "99",
        contractId: "CTEST",
        expiresAtMs: 1_900_000_000_000,
      },
    },
  });

  const noClock = planQueueRepair(input);
  const live = noClock.actions.find((a) => a.target.key === "CTEST|*|1")!;
  assert.equal(live.action, "keep", "expiry is not evaluated without nowMs");
  const orphan = noClock.actions.find((a) => a.target.key === "CTEST|*|99")!;
  assert.equal(orphan.action, "manual-review");
  assert.equal(orphan.automatic, false);
  assert.match(orphan.reasons.join(" "), /no queue record/);

  const withClock = planQueueRepair(input, { nowMs: 2000 });
  const stale = withClock.actions.find((a) => a.target.key === "CTEST|*|1")!;
  assert.equal(stale.action, "quarantine");
  assert.equal(stale.automatic, true);
  assert.match(stale.reasons.join(" "), /lease expired at 1000/);
});

test("input bounds: oversized bytes are not parsed, excess entries not classified", () => {
  const input = JSON.stringify({
    rounds: { "1": validRound("1"), "2": validRound("2") },
  });
  const oversized = planQueueRepair(input, { maxBytes: 16 });
  assert.equal(oversized.input.format, "oversized");
  assert.equal(oversized.input.entriesExamined, 0);
  assert.equal(oversized.actions.length, 1);
  assert.match(oversized.actions[0]!.reasons.join(" "), /over the 16-byte bound/);

  const tooMany = planQueueRepair(input, { maxEntries: 1 });
  assert.equal(tooMany.input.entriesExamined, 2);
  assert.equal(tooMany.actions.length, 1);
  assert.equal(tooMany.actions[0]!.target.kind, "file");
  assert.match(tooMany.actions[0]!.reasons.join(" "), /over the 1-entry bound/);

  assert.throws(() => planQueueRepair(input, { maxBytes: 0 }), RangeError);
});

// ---------------------------------------------------------------------------
// CLI: read-only, JSON stdout, documented exit codes, byte-identical input
// ---------------------------------------------------------------------------

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/queue.ts", ...args], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, ...env },
    encoding: "utf-8",
  });
}

const sha256File = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

test("repair-plan CLI prints JSON, exits 2 on proposals, and leaves input byte identical", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-repair-"));
  const storePath = join(tempDir, "keeper-store.json");
  writeFileSync(
    storePath,
    JSON.stringify({
      rounds: { "01": validRound("1"), "1": validRound("1"), "2": { roundId: "2" } },
      leases: {},
    }),
  );
  try {
    const before = sha256File(storePath);
    const first = runCli(["repair-plan", storePath]);
    assert.equal(first.status, 2, first.stdout + first.stderr);
    const plan = JSON.parse(first.stdout) as QueueRepairPlan;
    assert.equal(plan.mode, "dry-run");
    assert.equal(plan.readOnly, true);
    assert.equal(plan.input.sha256, before);
    assert.deepEqual(
      plan.actions.map((a) => a.action),
      ["keep", "drop-duplicate", "quarantine"],
    );
    assert.equal(sha256File(storePath), before, "input must be byte identical");

    const second = runCli(["repair-plan", storePath]);
    assert.equal(second.status, 2);
    assert.equal(second.stdout, first.stdout, "repeat run must produce the same plan");
    assert.equal(sha256File(storePath), before);
    assert.deepEqual(readdirSync(tempDir), ["keeper-store.json"]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("repair-plan CLI: clean queue exits 0; corrupt file exits 2 without a backup rename", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-repair-"));
  const cleanPath = join(tempDir, "clean.json");
  const corruptPath = join(tempDir, "corrupt.json");
  writeFileSync(cleanPath, JSON.stringify({ rounds: { "1": validRound("1") }, leases: {} }));
  writeFileSync(corruptPath, "{corrupt!!!");
  try {
    const clean = runCli(["repair-plan"], { KEEPER_STORE_PATH: cleanPath });
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.equal((JSON.parse(clean.stdout) as QueueRepairPlan).summary.hasProposals, false);

    const before = sha256File(corruptPath);
    const corrupt = runCli(["repair-plan", corruptPath]);
    assert.equal(corrupt.status, 2, corrupt.stdout + corrupt.stderr);
    const plan = JSON.parse(corrupt.stdout) as QueueRepairPlan;
    assert.equal(plan.input.format, "corrupt");
    assert.equal(plan.summary.needsManualReview, true);
    assert.equal(sha256File(corruptPath), before, "corrupt input must be byte identical");
    assert.deepEqual(
      readdirSync(tempDir).sort(),
      ["clean.json", "corrupt.json"],
      "no .corrupted backup may be created by a dry run",
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("repair-plan CLI: missing file and bad options exit 1 with JSON on stderr", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-repair-"));
  const missingPath = join(tempDir, "missing.json");
  try {
    const missing = runCli(["repair-plan", missingPath]);
    assert.equal(missing.status, 1);
    assert.match(JSON.parse(missing.stderr).error, /cannot read queue file/);
    assert.equal(existsSync(missingPath), false, "dry run must not create the file");

    const badFlag = runCli(["repair-plan", missingPath, "--apply"]);
    assert.equal(badFlag.status, 1);
    assert.match(JSON.parse(badFlag.stderr).error, /unknown option: --apply/);

    const badBound = runCli(["repair-plan", missingPath, "--max-bytes", "0"]);
    assert.equal(badBound.status, 1);
    assert.match(JSON.parse(badBound.stderr).error, /--max-bytes/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
