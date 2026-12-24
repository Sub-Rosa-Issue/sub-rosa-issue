import assert from "node:assert/strict";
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
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("queue CLI rejects an invalid round ID without persisting it", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-queue-"));
  const storePath = join(tempDir, "keeper-store.json");

  try {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/queue.ts", "add", "not-a-round"],
      {
        cwd: new URL("..", import.meta.url),
        env: { ...process.env, KEEPER_STORE_PATH: storePath },
        encoding: "utf-8",
      },
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /roundId must be a positive integer/);
    assert.equal(existsSync(storePath), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test(
  "queue CLI claims a round once and only its owner can release it",
  { timeout: 30_000 },
  () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-queue-"));
  const storePath = join(tempDir, "keeper-store.json");
  const baseEnv = {
    ...process.env,
    KEEPER_STORE_PATH: storePath,
    ROUND_CONTRACT_ID: "CLEASE",
    NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    KEEPER_LEASE_MS: "60000",
  };

  const run = (args: string[], owner: string) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/queue.ts", ...args], {
      cwd: new URL("..", import.meta.url),
      env: { ...baseEnv, KEEPER_OWNER: owner },
      encoding: "utf-8",
    });

  try {
    assert.equal(run(["add", "5"], "operator-a").status, 0);

    const first = run(["claim", "5"], "operator-a");
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /Claimed round 5 as operator-a/);

    const blocked = run(["claim", "5"], "operator-b");
    assert.equal(blocked.status, 1, "a second owner must not take the round");
    assert.match(blocked.stderr, /Round 5 is leased by operator-a/);

    const listed = run(["list"], "operator-a");
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /lease: operator-a until \d+/);

    const foreignRelease = run(["release", "5"], "operator-b");
    assert.equal(foreignRelease.status, 1);
    assert.match(foreignRelease.stderr, /no lease held by operator-b/);

    const release = run(["release", "5"], "operator-a");
    assert.equal(release.status, 0, release.stdout + release.stderr);
    assert.match(release.stdout, /Released the 5 lease held by operator-a/);

    const reclaimed = run(["claim", "5"], "operator-b");
    assert.equal(reclaimed.status, 0, reclaimed.stdout + reclaimed.stderr);
    assert.match(reclaimed.stdout, /Claimed round 5 as operator-b/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  },
);

test(
  "queue progress prints sorted read-only JSON from the store and checkpoint",
  { timeout: 30_000 },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-queue-progress-"));
    const storePath = join(tempDir, "keeper-store.json");
    const checkpointPath = join(tempDir, "checkpoint.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        rounds: {
          "1": {
            roundId: "1",
            lastStatus: "Open",
            phase: "awaiting-drand",
            retryCount: 0,
          },
          "2": {
            roundId: "2",
            lastStatus: "Settled",
            phase: "complete",
            retryCount: 0,
          },
        },
      }),
    );
    writeFileSync(
      checkpointPath,
      JSON.stringify({
        version: 1,
        network: "Test SDF Network ; September 2015",
        contractId: "CTEST",
        rounds: {
          "1": {
            roundId: "1",
            completedSteps: [],
            lastCompletedStep: null,
            lastTransactionHash: null,
            stepHashes: {},
            updatedAt: "2020-01-01T00:00:00.000Z",
          },
          "2": {
            roundId: "2",
            completedSteps: ["settle"],
            lastCompletedStep: "settle",
            lastTransactionHash: null,
            stepHashes: {},
            updatedAt: "2019-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const beforeStore = readFileSync(storePath, "utf8");
    const beforeCheckpoint = readFileSync(checkpointPath, "utf8");

    try {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/queue.ts", "progress", "--json"],
        {
          cwd: new URL("..", import.meta.url),
          env: {
            ...process.env,
            KEEPER_STORE_PATH: storePath,
            KEEPER_CHECKPOINT_PATH: checkpointPath,
          },
          encoding: "utf-8",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout) as Array<{
        roundId: string;
        classification: string;
        elapsedSeconds: number | null;
      }>;
      assert.deepEqual(report.map((entry) => entry.roundId), ["2", "1"]);
      assert.equal(report[0]?.classification, "terminal");
      assert.equal(report[1]?.classification, "overdue for review");
      assert.equal(readFileSync(storePath, "utf8"), beforeStore);
      assert.equal(readFileSync(checkpointPath, "utf8"), beforeCheckpoint);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "queue progress succeeds cleanly and stays read-only when the checkpoint is missing",
  { timeout: 30_000 },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-queue-progress-missing-"));
    const storePath = join(tempDir, "keeper-store.json");
    const checkpointPath = join(tempDir, "missing-checkpoint.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        rounds: {
          "1": {
            roundId: "1",
            lastStatus: "Open",
            phase: "awaiting-drand",
            retryCount: 0,
          },
        },
      }),
    );
    const beforeStore = readFileSync(storePath, "utf8");
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/queue.ts", ...args], {
        cwd: new URL("..", import.meta.url),
        env: {
          ...process.env,
          KEEPER_STORE_PATH: storePath,
          KEEPER_CHECKPOINT_PATH: checkpointPath,
        },
        encoding: "utf-8",
      });

    try {
      const first = run(["progress", "--json"]);
      const second = run(["progress", "--json"]);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(first.stdout, second.stdout);
      const report = JSON.parse(first.stdout) as Array<{
        roundId: string;
        classification: string;
        elapsedSeconds: number | null;
      }>;
      assert.equal(report.length, 1);
      assert.equal(report[0]?.roundId, "1");
      assert.equal(report[0]?.classification, "insufficient evidence");
      assert.equal(report[0]?.elapsedSeconds, null);
      assert.equal(existsSync(checkpointPath), false);
      assert.equal(readFileSync(storePath, "utf8"), beforeStore);
      assert.deepEqual(readdirSync(tempDir), ["keeper-store.json"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "queue progress accepts --store/--checkpoint and rejects bad arguments with exit 64",
  { timeout: 30_000 },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-queue-progress-flags-"));
    const storePath = join(tempDir, "store.json");
    const checkpointPath = join(tempDir, "checkpoint.json");
    writeFileSync(storePath, JSON.stringify({ rounds: {} }));
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/queue.ts", "progress", ...args], {
        cwd: new URL("..", import.meta.url),
        env: { ...process.env, KEEPER_STORE_PATH: "", KEEPER_CHECKPOINT_PATH: "" },
        encoding: "utf-8",
      });

    try {
      const ok = run(["--store", storePath, "--checkpoint", checkpointPath, "--json"]);
      assert.equal(ok.status, 0, ok.stderr);
      assert.deepEqual(JSON.parse(ok.stdout), []);
      assert.equal(existsSync(checkpointPath), false);

      for (const args of [["--bogus"], ["--store"], ["--store", "--json"], ["extra"]]) {
        const bad = run(args);
        assert.equal(bad.status, 64, args.join(" "));
        assert.match(bad.stderr, /Usage: npm run queue progress/);
      }
      assert.deepEqual(readdirSync(tempDir), ["store.json"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "queue progress leaves corrupt store and checkpoint files untouched",
  { timeout: 30_000 },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sub-rosa-queue-progress-corrupt-"));
    const storePath = join(tempDir, "keeper-store.json");
    const checkpointPath = join(tempDir, "keeper-checkpoint.json");
    writeFileSync(storePath, '{ "rounds": { "1": ');
    writeFileSync(checkpointPath, "{ not json");
    const beforeStore = readFileSync(storePath, "utf8");
    const beforeCheckpoint = readFileSync(checkpointPath, "utf8");

    try {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/queue.ts", "progress", "--json"],
        {
          cwd: new URL("..", import.meta.url),
          env: {
            ...process.env,
            KEEPER_STORE_PATH: storePath,
            KEEPER_CHECKPOINT_PATH: checkpointPath,
          },
          encoding: "utf-8",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), []);
      assert.equal(readFileSync(storePath, "utf8"), beforeStore);
      assert.equal(readFileSync(checkpointPath, "utf8"), beforeCheckpoint);
      assert.deepEqual(readdirSync(tempDir).sort(), [
        "keeper-checkpoint.json",
        "keeper-store.json",
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);
