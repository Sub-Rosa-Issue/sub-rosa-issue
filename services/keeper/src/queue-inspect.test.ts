// Copyright (c) 2026 Sub Rosa contributors
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  formatQueuedWorkJson,
  formatQueuedWorkText,
  inspectQueuedWork,
  KeeperQueueQueryError,
} from "./queue-inspect.js";

const NO_LOG = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

type StoreEntries = readonly (readonly [string, unknown])[];

function serializeObject(entries: StoreEntries): string {
  return `{${entries
    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
    .join(",")}}`;
}

function writeRawStore(
  storePath: string,
  rounds: StoreEntries,
  leases: StoreEntries = [],
): void {
  fs.writeFileSync(
    storePath,
    `{"rounds":${serializeObject(rounds)},"leases":${serializeObject(leases)}}`,
    "utf-8",
  );
}

function withStore(
  rounds: StoreEntries,
  leases: StoreEntries,
  run: (storePath: string, dir: string) => void,
): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sub-rosa-inspect-"));
  const storePath = path.join(dir, "keeper-store.json");
  try {
    writeRawStore(storePath, rounds, leases);
    run(storePath, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MIXED_ROUNDS: StoreEntries = [
  // Tied records: keys "01" and "1" both normalize to round id 1. The second
  // record must stay after the first because it came later in the source.
  [
    "01",
    {
      roundId: "01",
      lastStatus: "Open",
      phase: "awaiting-drand",
      queueStatus: "queued",
      retryCount: 0,
    },
  ],
  [
    "1",
    {
      roundId: "1",
      lastStatus: "Revealing",
      phase: "revealing",
      queueStatus: "in-flight",
      retryCount: 2,
      lastError: "rpc timeout",
      lastAction: "opened",
    },
  ],
  [
    "2",
    {
      roundId: "2",
      lastStatus: "Cleared",
      phase: "ready-to-settle",
      queueStatus: "queued",
      retryCount: 1,
      lastError: "NotCleared",
      lastAction: "revealed",
    },
  ],
  [
    "10",
    {
      roundId: "10",
      lastStatus: "Settled",
      queueStatus: "terminal",
      retryCount: 0,
      lastAction: "settled",
    },
  ],
  [
    "3",
    {
      roundId: "3",
      lastStatus: "Open",
      phase: "stale-open",
      queueStatus: "queued",
      retryCount: 0,
    },
  ],
];

const MIXED_LEASES: StoreEntries = [
  [
    "C1|net|1",
    {
      owner: "worker-a",
      roundId: "1",
      contractId: "C1",
      network: "net",
      expiresAtMs: 1_700_000_060_000,
    },
  ],
];

describe("inspectQueuedWork", () => {
  it("preserves source ordering for tied records and groups by step and state", () => {
    withStore(MIXED_ROUNDS, MIXED_LEASES, (storePath) => {
      const page = inspectQueuedWork({
        storePath,
        rounds: ["1"],
        logger: NO_LOG,
      });

      assert.equal(page.total, 2, "both tied records for round 1 match");
      assert.equal(page.count, 2);
      assert.equal(page.empty, false);
      assert.deepEqual(
        page.groups.map((g) => [g.step, g.state, g.count]),
        [
          ["open-reveal", "queued", 1],
          ["reveal", "in-flight", 1],
        ],
      );
      const items = page.groups.flatMap((g) => g.items);
      assert.deepEqual(items.map((i) => i.sourceIndex), [0, 1]);
      assert.deepEqual(items.map((i) => i.status), ["Open", "Revealing"]);

      const retrying = items[1];
      assert.equal(retrying.retry.count, 2);
      assert.equal(retrying.retry.lastError, "rpc timeout");
      assert.equal(retrying.retry.lastAction, "opened");
      assert.deepEqual(retrying.lease, {
        owner: "worker-a",
        expiresAtMs: 1_700_000_060_000,
      });
      // Neither record names a contract, so both see the lease held on round 1.
      assert.deepEqual(items[0].lease, {
        owner: "worker-a",
        expiresAtMs: 1_700_000_060_000,
      });
    });
  });

  it("shows a lease only on the round of the same contract and network", () => {
    const lease = (contractId: string, network: string, owner: string) =>
      [
        `${contractId}|${network}|7`,
        { owner, roundId: "7", contractId, network, expiresAtMs: 1_700_000_060_000 },
      ] as const;
    const rounds: StoreEntries = [
      ["7", { roundId: "7", contractId: "CA", network: "net", lastStatus: "Open", retryCount: 0 }],
    ];
    const leaseOf = (leases: StoreEntries) => {
      let found: unknown;
      withStore(rounds, leases, (storePath) => {
        const page = inspectQueuedWork({ storePath, rounds: ["7"], logger: NO_LOG });
        found = page.groups[0].items[0].lease;
      });
      return found;
    };

    const others = [lease("CB", "net", "worker-b"), lease("CA", "other", "worker-c")];
    assert.equal(leaseOf(others), null);
    assert.deepEqual(leaseOf([...others, lease("CA", "net", "worker-a")]), {
      owner: "worker-a",
      expiresAtMs: 1_700_000_060_000,
    });
  });

  it("handles mixed rounds, selecting a comma of round ids or all", () => {
    withStore(MIXED_ROUNDS, MIXED_LEASES, (storePath) => {
      const all = inspectQueuedWork({ storePath, logger: NO_LOG });
      assert.equal(all.total, 5);
      assert.equal(all.selection.rounds, "all");
      const orderedIds = all.groups.flatMap((g) => g.items).map((i) => i.roundId);
      assert.deepEqual(orderedIds, ["1", "1", "2", "3", "10"]);

      const selected = inspectQueuedWork({
        storePath,
        rounds: ["10", 2n, "3"],
        logger: NO_LOG,
      });
      assert.equal(selected.total, 3);
      assert.deepEqual(selected.selection.rounds, ["2", "3", "10"]);
      const stepsAndStates = selected.groups.map((g) => `${g.step}/${g.state}`);
      assert.deepEqual(stepsAndStates, ["settle/queued", "void/queued", "idle/terminal"]);

      const filtered = inspectQueuedWork({
        storePath,
        rounds: ["3"],
        logger: NO_LOG,
      });
      assert.equal(filtered.total, 1);
      assert.equal(filtered.groups[0].items[0].step, "void");
    });
  });

  it("validates round selection, page size, and continuation", () => {
    withStore(MIXED_ROUNDS, [], (storePath) => {
      assert.throws(
        () => inspectQueuedWork({ storePath, rounds: ["not-a-round"], logger: NO_LOG }),
        (e: unknown) =>
          e instanceof KeeperQueueQueryError && /positive integer/.test(e.message),
      );
      assert.throws(
        () => inspectQueuedWork({ storePath, rounds: [], logger: NO_LOG }),
        (e: unknown) => e instanceof KeeperQueueQueryError && /must not be empty/.test(e.message),
      );
      assert.throws(
        () => inspectQueuedWork({ storePath, rounds: ["1"], pageSize: 0, logger: NO_LOG }),
        KeeperQueueQueryError,
      );
      assert.throws(
        () => inspectQueuedWork({ storePath, rounds: ["1"], pageSize: 101, logger: NO_LOG }),
        KeeperQueueQueryError,
      );
      assert.throws(
        () => inspectQueuedWork({ storePath, rounds: ["1"], cursor: "garbage", logger: NO_LOG }),
        (e: unknown) =>
          e instanceof KeeperQueueQueryError && /continuation cursor/.test(e.message),
      );
      assert.throws(
        () =>
          inspectQueuedWork({
            storePath,
            rounds: "1,2" as unknown as string[],
            logger: NO_LOG,
          }),
        (e: unknown) =>
          e instanceof KeeperQueueQueryError && /must be "all" or a list/.test(e.message),
      );
    });
  });

  it("returns an explicit empty result for a valid selection with no records", () => {
    withStore(MIXED_ROUNDS, [], (storePath) => {
      const page = inspectQueuedWork({
        storePath,
        rounds: ["999"],
        logger: NO_LOG,
      });
      assert.equal(page.empty, true);
      assert.equal(page.total, 0);
      assert.equal(page.count, 0);
      assert.deepEqual(page.groups, []);
      assert.equal(page.nextCursor, null);
      assert.match(formatQueuedWorkText(page), /No queued work found for round 999/);
      assert.deepEqual(JSON.parse(formatQueuedWorkJson(page)), page);
    });
  });

  it("pages with a stable, repeatable continuation token", () => {
    withStore(MIXED_ROUNDS, [], (storePath) => {
      const first = inspectQueuedWork({
        storePath,
        rounds: "all",
        pageSize: 2,
        logger: NO_LOG,
      });
      assert.equal(first.count, 2);
      assert.equal(first.total, 5);
      assert.ok(first.nextCursor);

      // Repeating the same page request returns the same page and token.
      const repeatedFirst = inspectQueuedWork({
        storePath,
        rounds: "all",
        pageSize: 2,
        logger: NO_LOG,
      });
      assert.deepEqual(repeatedFirst, first);

      const second = inspectQueuedWork({
        storePath,
        rounds: "all",
        pageSize: 2,
        cursor: first.nextCursor!,
        logger: NO_LOG,
      });
      assert.equal(second.count, 2);
      const repeatedSecond = inspectQueuedWork({
        storePath,
        rounds: "all",
        pageSize: 2,
        cursor: first.nextCursor!,
        logger: NO_LOG,
      });
      assert.deepEqual(repeatedSecond, second);

      const third = inspectQueuedWork({
        storePath,
        rounds: "all",
        pageSize: 2,
        cursor: second.nextCursor!,
        logger: NO_LOG,
      });
      assert.equal(third.count, 1);
      assert.equal(third.nextCursor, null);
      assert.equal(third.empty, false);

      const walked = [first, second, third]
        .flatMap((page) => page.groups.flatMap((g) => g.items))
        .map((item) => `${item.roundId}:${item.sourceIndex}`);
      assert.deepEqual(walked, [
        "1:0",
        "1:1",
        "2:2",
        "3:4",
        "10:3",
      ]);

      // A cursor is tied to its selection.
      assert.throws(
        () =>
          inspectQueuedWork({
            storePath,
            rounds: ["1"],
            pageSize: 2,
            cursor: first.nextCursor!,
            logger: NO_LOG,
          }),
        (e: unknown) =>
          e instanceof KeeperQueueQueryError && /does not match/.test(e.message),
      );
    });
  });

  it("does not write to the store, even when the store is corrupted or malformed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sub-rosa-inspect-ro-"));
    try {
      const storePath = path.join(dir, "keeper-store.json");
      fs.writeFileSync(storePath, "{ corrupted json ! }", "utf-8");
      const before = fs.readFileSync(storePath, "utf-8");

      const page = inspectQueuedWork({
        storePath,
        rounds: "all",
        logger: NO_LOG,
      });
      assert.equal(page.empty, true);
      assert.equal(fs.readFileSync(storePath, "utf-8"), before);
      assert.deepEqual(fs.readdirSync(dir), ["keeper-store.json"]);

      fs.writeFileSync(
        storePath,
        JSON.stringify({
          rounds: {
            bad: { roundId: "nope", lastStatus: "Open" },
            "4": { roundId: "4", lastStatus: "Open", retryCount: 0 },
          },
        }),
      );
      const contentBefore = fs.readFileSync(storePath, "utf-8");
      const found = inspectQueuedWork({ storePath, rounds: ["4"], logger: NO_LOG });
      assert.equal(found.total, 1);
      assert.equal(found.groups[0].items[0].roundId, "4");
      assert.equal(fs.readFileSync(storePath, "utf-8"), contentBefore);
      assert.deepEqual(fs.readdirSync(dir), ["keeper-store.json"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats text output with groups, retries, leases, and continuation", () => {
    withStore(MIXED_ROUNDS, MIXED_LEASES, (storePath) => {
      const page = inspectQueuedWork({
        storePath,
        rounds: ["1", "2"],
        pageSize: 1,
        logger: NO_LOG,
      });
      const text = formatQueuedWorkText(page);
      assert.match(text, /Queued work for round 1, 2: 1 of 3 record\(s\)/);
      assert.match(text, /\[open-reveal \/ queued\] 1/);
      assert.match(text, /round 1 .*status=Open/);
      assert.match(text, /next cursor: /);
    });
  });
});

describe("queue CLI inspect-work", () => {
  const cwd = new URL("..", import.meta.url);

  it("prints paged JSON for a round selection", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sub-rosa-inspect-cli-"));
    const storePath = path.join(dir, "keeper-store.json");
    try {
      writeRawStore(storePath, MIXED_ROUNDS, MIXED_LEASES);
      const before = fs.readFileSync(storePath, "utf-8");
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/queue.ts", "inspect-work", "1,2", "--limit", "2", "--json"],
        {
          cwd,
          env: { ...process.env, KEEPER_STORE_PATH: storePath },
          encoding: "utf-8",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const page = JSON.parse(result.stdout);
      assert.equal(page.total, 3);
      assert.equal(page.count, 2);
      assert.ok(page.nextCursor);
      assert.equal(fs.readFileSync(storePath, "utf-8"), before, "inspect must not rewrite the store");

      const next = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/queue.ts",
          "inspect-work",
          "1,2",
          "--limit",
          "2",
          "--cursor",
          page.nextCursor,
          "--json",
        ],
        {
          cwd,
          env: { ...process.env, KEEPER_STORE_PATH: storePath },
          encoding: "utf-8",
        },
      );
      assert.equal(next.status, 0, next.stderr);
      const nextPage = JSON.parse(next.stdout);
      assert.equal(nextPage.count, 1);
      assert.equal(nextPage.nextCursor, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an invalid round selection and prints text output", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sub-rosa-inspect-cli-"));
    const storePath = path.join(dir, "keeper-store.json");
    try {
      writeRawStore(storePath, [], []);
      const invalid = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/queue.ts", "inspect-work", "not-a-round"],
        {
          cwd,
          env: { ...process.env, KEEPER_STORE_PATH: storePath },
          encoding: "utf-8",
        },
      );
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /positive integer/);

      const empty = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/queue.ts", "inspect-work", "7"],
        {
          cwd,
          env: { ...process.env, KEEPER_STORE_PATH: storePath },
          encoding: "utf-8",
        },
      );
      assert.equal(empty.status, 0, empty.stderr);
      assert.match(empty.stdout, /No queued work found for round 7/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
