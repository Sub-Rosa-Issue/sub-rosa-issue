import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  RECONCILE_EXIT,
  formatText,
  reconcileFiles,
  runReconcileCli,
  type ReconcileReport,
  type UnreadableReport,
} from "./reconcile.js";

const NETWORK = "Test SDF Network ; September 2015";
const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const SETTLED_STEPS = ["open-reveal", "reveal", "clear", "settle"];

let dir: string;
let storePath: string;
let checkpointPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sub-rosa-reconcile-"));
  storePath = join(dir, "keeper-store.json");
  checkpointPath = join(dir, "keeper-checkpoint.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface StoreRound {
  roundId?: string | number;
  lastStatus?: string;
  contractId?: string;
  network?: string;
}

function writeStore(rounds: Record<string, StoreRound | unknown>, extra: object = {}): void {
  writeFileSync(storePath, JSON.stringify({ rounds, leases: {}, ...extra }, null, 2));
}

function writeCheckpoint(
  rounds: Record<string, { completedSteps: string[] } | unknown>,
  binding: { network?: string; contractId?: string; version?: number } = {},
): void {
  writeFileSync(
    checkpointPath,
    JSON.stringify(
      {
        version: binding.version ?? 1,
        network: binding.network ?? NETWORK,
        contractId: binding.contractId ?? CONTRACT_A,
        rounds,
      },
      null,
      2,
    ),
  );
}

function storeRound(
  roundId: string,
  lastStatus: string,
  scope: { contractId?: string; network?: string } = { contractId: CONTRACT_A, network: NETWORK },
): StoreRound {
  return { roundId, lastStatus, ...scope };
}

function ckptRound(steps: string[]): { completedSteps: string[] } {
  return { completedSteps: steps };
}

/** Name, size, mtime and hash of every file in the directory. */
function snapshot(): string {
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const stat = statSync(path);
      const hash = stat.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "dir";
      return `${name}|${stat.size}|${stat.mtimeMs}|${hash}`;
    })
    .join("\n");
}

function report(): ReconcileReport {
  const result = reconcileFiles({ store: storePath, checkpoint: checkpointPath });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as ReconcileReport;
}

function unreadable(): UnreadableReport {
  const result = reconcileFiles({ store: storePath, checkpoint: checkpointPath });
  assert.equal(result.ok, false);
  return result as UnreadableReport;
}

function ids(entries: ReconcileReport["consistent"]): string[] {
  return entries.map((e) => e.roundId);
}

function reasonsOf(entries: ReconcileReport["consistent"], roundId: string): string[] {
  const entry = entries.find((e) => e.roundId === roundId);
  assert.ok(entry, `round ${roundId} not found`);
  return entry.reasons;
}

describe("matching", () => {
  test("a settled round present in both files is consistent", () => {
    writeStore({ "7": storeRound("7", "Settled") });
    writeCheckpoint({ "7": ckptRound(SETTLED_STEPS) });
    const before = snapshot();

    const result = report();

    assert.deepEqual(ids(result.consistent), ["7"]);
    assert.equal(result.summary.discrepancies, false);
    assert.deepEqual(result.consistent[0].store, { status: "Settled" });
    assert.equal(result.consistent[0].checkpoint?.lastCompletedStep, "settle");
    assert.equal(snapshot(), before, "the input files must not change");
  });

  test("two contracts sharing a round id are matched separately", () => {
    // Round 5 exists under contract A and contract B. Only A has a checkpoint.
    writeStore({
      "5": storeRound("5", "Settled", { contractId: CONTRACT_A, network: NETWORK }),
      "5@B": storeRound("5", "Settled", { contractId: CONTRACT_B, network: NETWORK }),
    });
    writeCheckpoint({ "5": ckptRound(SETTLED_STEPS) }, { contractId: CONTRACT_A });
    const before = snapshot();

    const result = report();

    assert.deepEqual(
      result.consistent.map((e) => [e.roundId, e.contractId]),
      [["5", CONTRACT_A]],
    );
    assert.deepEqual(
      result.missingCounterparts.map((e) => [e.roundId, e.contractId, e.reasons]),
      [["5", CONTRACT_B, ["missing-checkpoint"]]],
    );
    assert.equal(snapshot(), before);
  });

  test("a disagreement on one contract does not leak to the other contract's round", () => {
    writeStore({
      "5": storeRound("5", "Open", { contractId: CONTRACT_A, network: NETWORK }),
      "5@B": storeRound("5", "Settled", { contractId: CONTRACT_B, network: NETWORK }),
    });
    writeCheckpoint({ "5": ckptRound(SETTLED_STEPS) }, { contractId: CONTRACT_A });

    const result = report();

    // A: the checkpoint says settled while the queue says Open.
    assert.deepEqual(
      result.terminalDisagreements.map((e) => [e.contractId, e.reasons]),
      [[CONTRACT_A, ["checkpoint-terminal-store-open"]]],
    );
    // B: settled in the queue, no checkpoint for it at all.
    assert.deepEqual(
      result.missingCounterparts.map((e) => [e.contractId, e.reasons]),
      [[CONTRACT_B, ["missing-checkpoint"]]],
    );
    assert.equal(result.consistent.length, 0);
  });

  test("the same round id on two networks is matched separately", () => {
    writeStore({
      "3": storeRound("3", "Settled", { contractId: CONTRACT_A, network: "Public Global Stellar Network ; September 2015" }),
    });
    writeCheckpoint({ "3": ckptRound(SETTLED_STEPS) });

    const result = report();

    assert.deepEqual(result.consistent, []);
    assert.deepEqual(
      result.missingCounterparts.map((e) => e.reasons[0]).sort(),
      ["missing-checkpoint", "missing-store"],
    );
  });

  test("round ids beyond the safe integer range keep their exact value and stay distinct", () => {
    const high = "9007199254740993"; // 2^53 + 1: Number() would turn it into ...992
    const low = "9007199254740992";
    const huge = "340282366920938463463374607431768211455";
    writeStore({
      [high]: storeRound(high, "Settled"),
      [huge]: storeRound(huge, "Settled"),
    });
    writeCheckpoint({
      [high]: ckptRound(SETTLED_STEPS),
      [low]: ckptRound(SETTLED_STEPS),
      [huge]: ckptRound(SETTLED_STEPS),
    });
    const before = snapshot();

    const result = report();

    assert.deepEqual(ids(result.consistent), [high, huge]);
    assert.deepEqual(ids(result.missingCounterparts), [low]);
    assert.deepEqual(reasonsOf(result.missingCounterparts, low), ["missing-store"]);
    assert.equal(snapshot(), before);
  });

  test("round ids are normalized before matching", () => {
    writeStore({ "007": storeRound(" 7 ", "Settled") });
    writeCheckpoint({ "0007": ckptRound(SETTLED_STEPS) });

    const result = report();

    assert.deepEqual(ids(result.consistent), ["7"]);
    assert.deepEqual(result.skipped, []);
  });

  test("entries are ordered by contract, network and numeric round id, not text", () => {
    writeStore({
      "10": storeRound("10", "Open"),
      "9": storeRound("9", "Open"),
      "100": storeRound("100", "Open"),
    });
    writeCheckpoint({});

    assert.deepEqual(ids(report().missingCounterparts), ["9", "10", "100"]);
  });

  test("a queue record with no contract or network matches the checkpoint's scope and says so", () => {
    writeStore({ "4": { roundId: "4", lastStatus: "Settled" } });
    writeCheckpoint({ "4": ckptRound(SETTLED_STEPS) });

    const result = report();

    assert.equal(result.consistent.length, 1);
    assert.equal(result.consistent[0].assumedScope, true);
    assert.equal(result.consistent[0].contractId, CONTRACT_A);
    assert.equal(result.consistent[0].network, NETWORK);
  });
});

describe("classification", () => {
  test("a queue record with no checkpoint, and the reverse, are reported as missing counterparts", () => {
    writeStore({ "1": storeRound("1", "Open"), "2": storeRound("2", "Revealing") });
    writeCheckpoint({ "2": ckptRound(["open-reveal"]), "3": ckptRound(["open-reveal", "reveal"]) });

    const result = report();

    assert.deepEqual(ids(result.consistent), ["2"]);
    assert.deepEqual(reasonsOf(result.missingCounterparts, "1"), ["missing-checkpoint"]);
    assert.deepEqual(reasonsOf(result.missingCounterparts, "3"), ["missing-store"]);
    assert.equal(result.summary.discrepancies, true);
  });

  test("terminal in the queue but open in the checkpoint", () => {
    writeStore({ "8": storeRound("8", "Settled"), "9": storeRound("9", "Voided") });
    writeCheckpoint({ "8": ckptRound(["open-reveal", "reveal"]), "9": ckptRound([]) });

    const result = report();

    assert.deepEqual(reasonsOf(result.terminalDisagreements, "8"), ["store-terminal-checkpoint-open"]);
    assert.deepEqual(reasonsOf(result.terminalDisagreements, "9"), ["store-terminal-checkpoint-open"]);
  });

  test("terminal in the checkpoint but open in the queue", () => {
    writeStore({ "8": storeRound("8", "Cleared"), "9": storeRound("9", "Unknown") });
    writeCheckpoint({ "8": ckptRound(SETTLED_STEPS), "9": ckptRound(["reveal", "clear", "void"]) });

    const result = report();

    assert.deepEqual(reasonsOf(result.terminalDisagreements, "8"), ["checkpoint-terminal-store-open"]);
    assert.deepEqual(reasonsOf(result.terminalDisagreements, "9"), ["checkpoint-terminal-store-open"]);
  });

  test("both terminal but not the same outcome follows the existing step to status mapping", () => {
    writeStore({
      "1": storeRound("1", "Settled"), // checkpoint says void: a Settled round is not Voided
      "2": storeRound("2", "Voided"), // checkpoint says settle: Voided satisfies settle
      "3": storeRound("3", "Voided"),
      "4": storeRound("4", "Settled"),
    });
    writeCheckpoint({
      "1": ckptRound(["reveal", "void"]),
      "2": ckptRound(SETTLED_STEPS),
      "3": ckptRound(["reveal", "void"]),
      "4": ckptRound(SETTLED_STEPS),
    });

    const result = report();

    assert.deepEqual(reasonsOf(result.terminalDisagreements, "1"), ["terminal-status-mismatch"]);
    assert.deepEqual(ids(result.terminalDisagreements), ["1"]);
    assert.deepEqual(ids(result.consistent), ["2", "3", "4"]);
  });

  test("non-terminal progress that differs between the files is not a discrepancy", () => {
    writeStore({ "1": storeRound("1", "Open"), "2": storeRound("2", "Revealing") });
    writeCheckpoint({ "1": ckptRound(["open-reveal", "reveal"]), "2": ckptRound(["open-reveal", "reveal", "clear"]) });

    const result = report();

    assert.deepEqual(ids(result.consistent), ["1", "2"]);
    assert.equal(result.summary.discrepancies, false);
  });

  test("unknown step names are ignored, not treated as terminal", () => {
    writeStore({ "1": storeRound("1", "Open") });
    writeCheckpoint({ "1": ckptRound(["reveal", "settled", "SETTLE", "bogus"]) });

    assert.deepEqual(report().consistent[0].checkpoint?.completedSteps, ["reveal"]);
  });
});

describe("unusable records", () => {
  test("records that cannot be matched are listed as skipped, not silently dropped", () => {
    writeStore({
      "1": storeRound("1", "Open"),
      "not-a-round": storeRound("not-a-round", "Open"),
      "-4": { roundId: -4, lastStatus: "Open" },
      "9007199254740993": { roundId: 9007199254740993, lastStatus: "Open" }, // number past the safe range
      "6": "oops",
      "7": null,
    });
    writeCheckpoint({ "1": ckptRound(["reveal"]), "zero": ckptRound([]), "2": 5 });

    const result = report();

    assert.deepEqual(ids(result.consistent), ["1"]);
    assert.deepEqual(
      result.skipped.map((s) => `${s.input}:${s.key}:${s.reason}`),
      [
        "checkpoint:2:invalid-record",
        "checkpoint:zero:invalid-round-id",
        "store:-4:invalid-round-id",
        "store:6:invalid-record",
        "store:7:invalid-record",
        "store:9007199254740993:invalid-round-id",
        "store:not-a-round:invalid-round-id",
      ],
    );
    assert.equal(result.summary.discrepancies, true);
  });

  test("two records for the same round are reported, and the first one is used", () => {
    writeStore({ "5": storeRound("5", "Settled"), "05": storeRound("5", "Open") });
    writeCheckpoint({ "5": ckptRound(SETTLED_STEPS), "0005": ckptRound([]) });

    const result = report();

    assert.deepEqual(ids(result.consistent), ["5"]);
    assert.deepEqual(
      result.skipped.map((s) => `${s.input}:${s.key}:${s.reason}`),
      ["checkpoint:0005:duplicate-record", "store:05:duplicate-record"],
    );
  });
});

describe("unreadable input is not a report", () => {
  test("a missing file", () => {
    writeCheckpoint({});

    const result = unreadable();

    assert.deepEqual(
      result.errors.map((e) => [e.input, e.code]),
      [["store", "file-missing"]],
    );
  });

  test("an empty file, invalid JSON, a directory and the wrong shape", () => {
    writeFileSync(storePath, "  \n");
    mkdirSync(checkpointPath);
    assert.deepEqual(
      unreadable().errors.map((e) => [e.input, e.code]),
      [
        ["store", "file-empty"],
        ["checkpoint", "file-not-regular"],
      ],
    );
    rmSync(checkpointPath, { recursive: true });

    writeFileSync(storePath, "{ not json");
    writeFileSync(checkpointPath, JSON.stringify({ version: 1, rounds: {} }));
    assert.deepEqual(
      unreadable().errors.map((e) => [e.input, e.code]),
      [
        ["store", "invalid-json"],
        ["checkpoint", "invalid-shape"],
      ],
    );

    writeFileSync(storePath, JSON.stringify([]));
    writeCheckpoint({}, { version: 2 });
    assert.deepEqual(
      unreadable().errors.map((e) => [e.input, e.code]),
      [
        ["store", "invalid-shape"],
        ["checkpoint", "unsupported-version"],
      ],
    );

    writeFileSync(storePath, JSON.stringify({ leases: {} }));
    assert.equal(unreadable().errors[0].code, "invalid-shape");
  });

  test("errors never echo the contents of a bad file", () => {
    writeFileSync(storePath, '{"apiKey": "SECRET-VALUE-123", oops');
    writeCheckpoint({});

    const text = formatText(unreadable());

    assert.doesNotMatch(text, /SECRET-VALUE-123/);
    assert.match(text, /store: invalid-json/);
  });

  test("an empty queue is a valid report, not an error", () => {
    writeStore({});
    writeCheckpoint({});

    const result = report();

    assert.equal(result.summary.discrepancies, false);
  });

  test("a missing checkpoint is treated as an empty checkpoint without creating it", () => {
    writeStore({ "1": storeRound("1", "Open") });
    const before = snapshot();

    const result = report();

    assert.deepEqual(ids(result.missingCounterparts), ["1"]);
    assert.deepEqual(result.missingCounterparts[0].reasons, ["missing-checkpoint"]);
    assert.equal(result.summary.discrepancies, true);
    assert.equal(snapshot(), before, "the missing checkpoint must not be created");
  });
});

describe("text output", () => {
  test("is stable and quotes file-supplied text so it cannot forge a line", () => {
    writeStore({
      "1": storeRound("1", "Settled\nResult: no discrepancies"),
      "evil\nResult: no discrepancies": storeRound("x", "Open"),
    });
    writeCheckpoint({ "1": ckptRound(["reveal"]) });

    const first = formatText(report());
    const second = formatText(report());

    assert.equal(first, second);
    const resultLines = first.split("\n").filter((line) => line.startsWith("Result:"));
    assert.equal(resultLines.length, 1);
    assert.match(first, /Skipped records \(1\)/);
    assert.match(first, /discrepancies found/);
  });
});

/** The real CLI, in a child process. */
function runCli(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/queue.ts", "reconcile", ...args], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, KEEPER_STORE_PATH: "", KEEPER_CHECKPOINT_PATH: "", ...env },
    encoding: "utf-8",
  });
}

describe("command line", () => {
  test("a clean report exits 0 and leaves both files byte-identical", () => {
    writeStore({ "1": storeRound("1", "Settled") }, { leases: { k: { owner: "w", roundId: "1", expiresAtMs: 1 } } });
    writeCheckpoint({ "1": ckptRound(SETTLED_STEPS) });
    const before = snapshot();

    const result = runCli(["--store", storePath, "--checkpoint", checkpointPath]);

    assert.equal(result.status, RECONCILE_EXIT.clean, result.stdout + result.stderr);
    assert.match(result.stdout, /Result: no discrepancies/);
    assert.equal(snapshot(), before);
  });

  test("discrepancies exit 1, unreadable input exits 2, and the two are told apart", () => {
    writeStore({ "1": storeRound("1", "Settled") });
    writeCheckpoint({ "1": ckptRound(["reveal"]) });
    const before = snapshot();

    const found = runCli(["--store", storePath, "--checkpoint", checkpointPath, "--json"]);
    assert.equal(found.status, RECONCILE_EXIT.discrepancies, found.stdout + found.stderr);
    const parsed = JSON.parse(found.stdout) as ReconcileReport;
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.terminalDisagreements.map((e) => [e.roundId, e.reasons]),
      [["1", ["store-terminal-checkpoint-open"]]],
    );
    assert.equal(snapshot(), before);

    const missing = runCli(["--store", join(dir, "nope.json"), "--checkpoint", checkpointPath, "--json"]);
    assert.equal(missing.status, RECONCILE_EXIT.unreadable);
    const error = JSON.parse(missing.stdout) as UnreadableReport;
    assert.equal(error.ok, false);
    assert.equal(error.errors[0].code, "file-missing");
    assert.equal(snapshot(), before);
  });

  test("a missing store file is not created and no other file appears", () => {
    writeCheckpoint({});
    const before = snapshot();

    const result = runCli(["--store", join(dir, "absent.json"), "--checkpoint", checkpointPath]);

    assert.equal(result.status, RECONCILE_EXIT.unreadable);
    assert.match(result.stderr, /store: file-missing/);
    assert.equal(snapshot(), before);
  });

  test("a missing checkpoint succeeds with a report and creates nothing", () => {
    writeStore({ "1": storeRound("1", "Open") });
    const before = snapshot();
    const missingCheckpoint = join(dir, "absent-checkpoint.json");

    const result = runCli([
      "--store",
      storePath,
      "--checkpoint",
      missingCheckpoint,
      "--json",
    ]);

    assert.equal(result.status, RECONCILE_EXIT.discrepancies, result.stderr);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout) as ReconcileReport;
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.missingCounterparts.map((e) => [e.roundId, e.reasons[0]]),
      [["1", "missing-checkpoint"]],
    );
    assert.equal(snapshot(), before);
  });

  test("a missing checkpoint with an empty queue exits cleanly", () => {
    writeStore({});
    const before = snapshot();
    const missingCheckpoint = join(dir, "absent-checkpoint.json");

    const result = runCli([
      "--store",
      storePath,
      "--checkpoint",
      missingCheckpoint,
    ]);

    assert.equal(result.status, RECONCILE_EXIT.clean, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(snapshot(), before);
  });

  test("a corrupted file is reported but not moved aside, repaired or rewritten", () => {
    writeFileSync(storePath, '{"rounds": {"1": ');
    writeCheckpoint({ "1": ckptRound([]) });
    const before = snapshot();

    const result = runCli(["--store", storePath, "--checkpoint", checkpointPath]);

    assert.equal(result.status, RECONCILE_EXIT.unreadable);
    assert.match(result.stderr, /store: invalid-json/);
    assert.equal(snapshot(), before);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.includes("corrupted") || name.includes(".tmp")),
      [],
    );
  });

  test("a checkpoint bound to another contract is read without the startup binding check", () => {
    writeStore({ "1": storeRound("1", "Settled") });
    writeCheckpoint({ "1": ckptRound(SETTLED_STEPS) }, { contractId: CONTRACT_B });
    const before = snapshot();

    const result = runCli(["--store", storePath, "--checkpoint", checkpointPath, "--json"], {
      ROUND_CONTRACT_ID: CONTRACT_A,
      NETWORK_PASSPHRASE: NETWORK,
    });

    // The keeper would refuse to start on this checkpoint. The report just shows that the
    // two files describe different contracts.
    assert.equal(result.status, RECONCILE_EXIT.discrepancies);
    const parsed = JSON.parse(result.stdout) as ReconcileReport;
    assert.deepEqual(parsed.missingCounterparts.map((e) => e.reasons[0]).sort(), [
      "missing-checkpoint",
      "missing-store",
    ]);
    assert.equal(snapshot(), before);
  });

  test("paths default to KEEPER_STORE_PATH and KEEPER_CHECKPOINT_PATH", () => {
    writeStore({ "1": storeRound("1", "Settled") });
    writeCheckpoint({ "1": ckptRound(SETTLED_STEPS) });

    const result = runCli([], { KEEPER_STORE_PATH: storePath, KEEPER_CHECKPOINT_PATH: checkpointPath });

    assert.equal(result.status, RECONCILE_EXIT.clean, result.stdout + result.stderr);
  });

  test("running it twice prints the same bytes", () => {
    writeStore({ "2": storeRound("2", "Open"), "1": storeRound("1", "Settled") });
    writeCheckpoint({ "1": ckptRound(["reveal"]), "3": ckptRound([]) });
    const args = ["--store", storePath, "--checkpoint", checkpointPath, "--json"];

    assert.equal(runCli(args).stdout, runCli(args).stdout);
  });

  test("bad arguments exit 64 and change nothing", () => {
    writeStore({});
    writeCheckpoint({});
    const before = snapshot();

    for (const args of [["--bogus"], ["--store"], ["--store", "--json"], ["extra"]]) {
      const result = runCli(args);
      assert.equal(result.status, RECONCILE_EXIT.usage, args.join(" "));
      assert.match(result.stderr, /Usage: npm run queue reconcile/);
    }
    assert.equal(snapshot(), before);
  });

  test("runReconcileCli can be driven without a process", () => {
    writeStore({ "1": storeRound("1", "Open") });
    writeCheckpoint({});
    const out: string[] = [];
    const err: string[] = [];

    const code = runReconcileCli(["--json"], {
      env: { KEEPER_STORE_PATH: storePath, KEEPER_CHECKPOINT_PATH: checkpointPath },
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    });

    assert.equal(code, RECONCILE_EXIT.discrepancies);
    assert.equal(err.length, 0);
    assert.equal((JSON.parse(out.join("")) as ReconcileReport).missingCounterparts.length, 1);
  });
});
