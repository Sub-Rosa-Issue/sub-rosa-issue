// Copyright (c) 2026 Sub Rosa contributors
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createFakeTime } from "@sub-rosa/time";

import {
  buildKeeperProgressReport,
  buildRoundProgressView,
  buildKeeperStatus,
  buildRoundStatus,
  checkHealth,
  ROUND_PROGRESS_REVIEW_AFTER_MS,
  ROUND_PROGRESS_REVIEW_RETRY_THRESHOLD,
  type BuildStatusSource,
} from "./status.js";
import type { KeeperCheckpoint, KeeperCheckpointFile } from "./checkpoint.js";
import type { GuardSkipRecord } from "./settlement-guard.js";
import type { WatchedRound } from "./store.js";

const TEST_NOW_SECONDS = createFakeTime(1_700_000_000_000).clock.nowSeconds();

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

// Complete BidState placeholder with neutral status fields.
function bidState(revealedValue: bigint | null) {
  return {
    commitment: Buffer.from("00"),
    escrow: 0n,
    revealed_nonce: undefined,
    revealed_value: revealedValue === null ? undefined : revealedValue,
    settled: false,
    valid: false,
  } as import("@sub-rosa/sdk").BidState;
}

function drandOk(genesisTime = 1_000, period = 3, signatureReady = false) {
  return {
    chain: () => ({
      info: async () => ({ genesis_time: genesisTime, period }),
    }),
    // drand-client uses chain().info() for info but client.get(round) for beacons.
    get: async (_round: number) => {
      if (!signatureReady) throw new Error("round not published yet");
      return { round: _round, signature: "0x" + "00".repeat(96) };
    },
  } as never;
}

function drandDown() {
  return {
    chain: () => ({
      info: async () => {
        throw new Error("drand unreachable");
      },
    }),
  } as never;
}

function baseRound(
  overrides: Record<string, unknown> & { status?: string },
) {
  const { clock } = createFakeTime(1_700_000_000_000);
  const nowSeconds = clock.nowSeconds();
  const clearingRuleTag =
    (overrides.clearingRule as "HighestBid" | "LowestBid" | undefined) ??
    "HighestBid";
  return {
    status: {
      tag: (overrides.status as string | undefined) ?? "Open",
    } as import("@sub-rosa/sdk").Status,
    reveal_round: BigInt(
      (overrides.revealRound as number | bigint | undefined) ?? 100,
    ),
    commit_deadline: BigInt(
      (overrides.commitDeadline as number | bigint | undefined) ??
        nowSeconds + 3600,
    ),
    reveal_deadline: BigInt(
      (overrides.revealDeadline as number | bigint | undefined) ??
        nowSeconds + 7200,
    ),
    bidders: (overrides.bidders ?? []) as string[],
    winner: (overrides.winner ?? null) as string | null,
    winning_bid: BigInt(
      (overrides.winningBid as number | bigint | undefined) ?? 0,
    ),
    clearing_rule: { tag: clearingRuleTag } as import("@sub-rosa/sdk").ClearingRule,
    auditor_pubkey: Buffer.from("aa"),
    item_ref: Buffer.from("bb".repeat(32), "hex"),
    operator: "GOPERATOR",
  } as import("@sub-rosa/sdk").Round;
}

function readerOk(
  overrides: Record<string, unknown> & { status?: string } = {},
): import("./status.js").StatusReader {
  const state = baseRound(overrides);
  const bidStates = (overrides.bidStates ?? []) as Array<{
    revealed_value: bigint | null;
  }>;
  let stateIdx = 0;
  return {
    getRound: async () => state,
    getBidState: async () => {
      const next = bidStates[stateIdx++];
      return bidState(next?.revealed_value ?? null);
    },
  };
}

function readerDown() {
  return {
    getRound: async () => {
      throw new Error("rpc connection refused");
    },
    getBidState: async () => {
      throw new Error("rpc connection refused");
    },
  };
}

function readerNotFound() {
  return {
    getRound: async () => {
      throw new Error("HostError: RoundNotFound(1)");
    },
    getBidState: async () => {
      throw new Error("HostError: RoundNotFound(1)");
    },
  };
}

function makeSource(overrides: Partial<BuildStatusSource> = {}): BuildStatusSource {
  return {
    reader: readerOk(),
    drand: drandOk(),
    storeRounds: () => [],
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB",
    network: "Test SDF Network ; September 2015",
    ...overrides,
  };
}

describe("keeper round progress report", () => {
  const nowMs = 1_700_000_000_000;
  const clock = createFakeTime(nowMs).clock;
  const checkpointAt = (ageMs: number) =>
    new Date(nowMs - ageMs).toISOString();
  const round = (
    roundId: string,
    lastStatus: string,
    phase: WatchedRound["phase"],
    retryCount = 0,
  ): WatchedRound => ({ roundId, lastStatus, phase, retryCount });
  const checkpointEntry = (roundId: string, updatedAt: string): KeeperCheckpoint => ({
    roundId,
    completedSteps: [],
    lastCompletedStep: null,
    lastTransactionHash: null,
    stepHashes: {},
    updatedAt,
  });

  it("distinguishes expected waits, stale active rounds, missing timestamps, and terminal rounds", () => {
    const progress = buildKeeperProgressReport(
      [
        round("1", "Open", "awaiting-drand"),
        round("2", "Revealing", "revealing"),
        round("3", "Open", "awaiting-drand"),
        round("4", "Settled", "complete"),
      ],
      {
        version: 1,
        network: "test",
        contractId: "contract",
        rounds: {
          "1": checkpointEntry("1", checkpointAt(5 * 60_000)),
          "2": checkpointEntry(
            "2",
            checkpointAt(ROUND_PROGRESS_REVIEW_AFTER_MS + 1),
          ),
          "4": checkpointEntry("4", checkpointAt(24 * 60 * 60_000)),
        },
      } satisfies KeeperCheckpointFile,
      clock,
    );

    assert.deepEqual(
      progress.map(({ roundId, classification }) => [roundId, classification]),
      [
        ["4", "terminal"],
        ["2", "overdue for review"],
        ["1", "waiting"],
        ["3", "insufficient evidence"],
      ],
    );
    assert.equal(progress[0].elapsedMs, 24 * 60 * 60_000);
    assert.equal(progress[3].elapsedMs, null);
  });

  it("flags repeated retries at the documented threshold and treats the exact age threshold as overdue", () => {
    const retryRound = buildRoundProgressView(
      {
        round: round(
          "5",
          "Open",
          "awaiting-drand",
          ROUND_PROGRESS_REVIEW_RETRY_THRESHOLD,
        ),
        checkpointAt: checkpointAt(1),
      },
      clock,
    );
    const ageRound = buildRoundProgressView(
      {
        round: round("6", "Open", "awaiting-drand"),
        checkpointAt: checkpointAt(ROUND_PROGRESS_REVIEW_AFTER_MS),
      },
      clock,
    );

    assert.equal(retryRound.classification, "overdue for review");
    assert.equal(ageRound.classification, "overdue for review");

    const unknownPhase = buildRoundProgressView(
      {
        round: round("7", "Unknown", undefined),
        checkpointAt: checkpointAt(1),
      },
      clock,
    );
    assert.equal(unknownPhase.classification, "insufficient evidence");
  });
});

// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------

describe("buildKeeperStatus — empty state", () => {
  it("returns an empty rounds array and ok health when no rounds are tracked", async () => {
    const res = await buildKeeperStatus(makeSource());
    assert.deepEqual(res.rounds, []);
    assert.equal(res.contractId, "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB");
    assert.equal(res.network, "Test SDF Network ; September 2015");
    assert.equal(res.health.rpc, "ok");
    assert.equal(res.health.drand, "ok");
    assert.ok(typeof res.uptimeSeconds === "number");
    assert.ok(res.now.length > 0);
  });
});

// ---------------------------------------------------------------------------
// Pending round (Open, R not yet published)
// ---------------------------------------------------------------------------

describe("buildRoundStatus — pending round", () => {
  it("reports awaiting-drand when R is in the future", async () => {
    const now = TEST_NOW_SECONDS;
    // Drand genesis far in the future so that R=1_000_000 has not been reached.
    const source = makeSource({
      reader: readerOk({
        status: "Open",
        revealRound: 1_000_000,
        commitDeadline: now + 3600,
        revealDeadline: now + 7200,
        bidders: ["GAAA", "GBBB"],
      }),
      drand: drandOk(now + 1_000_000, 3),
      nowSeconds: now,
      storeRounds: () => [
        {
          roundId: "1",
          lastStatus: "Open",
          retryCount: 0,
        },
      ] as WatchedRound[],
    });
    const res = await buildKeeperStatus(source);
    assert.equal(res.rounds.length, 1);
    const r = res.rounds[0];
    assert.equal(r.status, "Open");
    assert.equal(r.phase, "awaiting-drand");
    assert.equal(r.revealReady, false);
    assert.equal(r.bidderCount, 2);
    assert.equal(r.commitClosed, false);
    assert.equal(r.revealWindowOpen, false);
    assert.equal(r.settlement, "none");
  });
});

// ---------------------------------------------------------------------------
// Ready-to-open (Open, R published, signature available)
// ---------------------------------------------------------------------------

describe("buildRoundStatus — ready-to-open", () => {
  it("reports revealReady=true when R is published and signature available", async () => {
    const now = TEST_NOW_SECONDS;
    const source = makeSource({
      reader: readerOk({
        status: "Open",
        revealRound: 1,
        commitDeadline: now + 3600,
        revealDeadline: now + 7200,
        bidders: ["GCCC"],
      }),
      drand: drandOk(1_000, 3, true),
      nowSeconds: now,
      storeRounds: () => [
        {
          roundId: "2",
          lastStatus: "Open",
          retryCount: 0,
        },
      ] as WatchedRound[],
    });
    const res = await buildKeeperStatus(source);
    const r = res.rounds[0];
    assert.equal(r.status, "Open");
    assert.equal(r.revealReady, true);
    assert.equal(r.phase, "awaiting-drand");
    assert.equal(r.bidderCount, 1);
  });
});

// ---------------------------------------------------------------------------
// Settled round
// ---------------------------------------------------------------------------

describe("buildRoundStatus — settled round", () => {
  it("reports terminal settlement and complete phase", async () => {
    const now = TEST_NOW_SECONDS;
    const source = makeSource({
      reader: readerOk({
        status: "Settled",
        revealRound: 1,
        commitDeadline: now - 7200,
        revealDeadline: now - 3600,
        bidders: ["GDDD"],
        winner: "GDDD",
        winningBid: 100n,
      }),
      storeRounds: () => [
        {
          roundId: "3",
          lastStatus: "Settled",
          retryCount: 0,
          lastAction: "settled",
        },
      ] as WatchedRound[],
    });
    const res = await buildKeeperStatus(source);
    const r = res.rounds[0];
    assert.equal(r.status, "Settled");
    assert.equal(r.phase, "complete");
    assert.equal(r.settlement, "terminal");
    assert.equal(r.winner, "GDDD");
    assert.equal(r.winningValue, "100");
    assert.equal(r.lastKeeperAction, "settled");
  });
});

// ---------------------------------------------------------------------------
// Settlement guard refusal (Issue #385)
// ---------------------------------------------------------------------------

describe("buildRoundStatus — settlement guard refusal", () => {
  it("surfaces the typed reason the guard refused to submit", async () => {
    const now = TEST_NOW_SECONDS;
    const skip: GuardSkipRecord = {
      action: "settle",
      reason: "refund_missing",
      detail: "escrow for GBBB is unreadable; its refund cannot be verified",
      at: "2026-09-30T00:00:00.000Z",
    };
    const source = makeSource({
      reader: readerOk({
        status: "Cleared",
        revealRound: 1,
        commitDeadline: now - 7200,
        revealDeadline: now - 3600,
        bidders: ["GAAA", "GBBB"],
        winner: "GAAA",
        winningBid: 700n,
      }),
      storeRounds: () => [
        { roundId: "4", lastStatus: "Cleared", retryCount: 0 },
      ] as WatchedRound[],
      settleIndicator: () => "pending",
      guardSkip: (roundId) => (roundId === 4n ? skip : null),
    });

    const res = await buildKeeperStatus(source);
    const r = res.rounds[0];
    assert.deepEqual(r.guardSkip, skip, "the full refusal record is served");
    assert.equal(
      r.guardSkipIndicator,
      "settle refused: refund_missing",
      "the compact indicator names the action and the typed reason",
    );
  });

  it("reports no refusal when the guard let the submission through", async () => {
    const source = makeSource({
      storeRounds: () => [
        { roundId: "5", lastStatus: "Cleared", retryCount: 0 },
      ] as WatchedRound[],
      guardSkip: () => null,
    });
    const res = await buildKeeperStatus(source);
    assert.equal(res.rounds[0].guardSkip, null);
    assert.equal(res.rounds[0].guardSkipIndicator, null);
  });
});

// ---------------------------------------------------------------------------
// Upstream failure states
// ---------------------------------------------------------------------------

describe("buildKeeperStatus — upstream failure", () => {
  it("marks RPC as down when getRound throws a non-NotFound error", async () => {
    const source = makeSource({ reader: readerDown() });
    const health = await checkHealth(source.reader, source.drand);
    assert.equal(health.rpc, "down");
    assert.match(String(health.reason ?? ""), /rpc/);
  });

  it("marks drand as down when chain info throws", async () => {
    const source = makeSource({ drand: drandDown() });
    const health = await checkHealth(source.reader, source.drand);
    assert.equal(health.drand, "down");
    assert.match(String(health.reason ?? ""), /drand/);
  });

  it("redacts upstream error details from health reason", async () => {
    const secretUrl = "https://rpc.internal.example/secret-key-xyz";
    const reader = {
      getRound: async () => {
        throw new Error(`connection refused: ${secretUrl}`);
      },
      getBidState: async () => ({ revealed_value: null }) as never,
    };
    const drand = {
      chain: () => ({
        info: async () => {
          throw new Error(`timeout contacting ${secretUrl}`);
        },
      }),
    } as never;

    const health = await checkHealth(reader, drand);
    assert.equal(health.rpc, "down");
    assert.equal(health.drand, "down");
    assert.equal(health.reason, "rpc: unavailable; drand: unavailable");
    const serialized = JSON.stringify(health);
    assert.doesNotMatch(serialized, /secret-key-xyz/);
    assert.doesNotMatch(serialized, /rpc\.internal\.example/);
  });

  it("does not crash when a tracked round is missing on-chain", async () => {
    const source = makeSource({
      reader: readerNotFound(),
      storeRounds: () => [
        {
          roundId: "42",
          lastStatus: "Unknown",
          retryCount: 1,
          lastError: "rpc connection refused",
        },
      ] as WatchedRound[],
    });
    const res = await buildKeeperStatus(source);
    assert.equal(res.rounds.length, 1);
    const r = res.rounds[0];
    assert.equal(r.status, "NotFound");
    assert.equal(r.lastError, "The operation could not be completed. Please try again or contact support.");
    assert.equal(r.retryCount, 1);
  });

  it("does not crash when a tracked round throws a non-NotFound error", async () => {
    const source = makeSource({
      reader: readerDown(),
      storeRounds: () => [
        {
          roundId: "7",
          lastStatus: "Unknown",
          retryCount: 2,
          lastError: "rpc connection refused",
        },
      ] as WatchedRound[],
    });
    const res = await buildKeeperStatus(source);
    assert.equal(res.rounds.length, 1);
    const r = res.rounds[0];
    assert.equal(r.status, "Unknown");
    assert.equal(r.lastError, "The operation could not be completed. Please try again or contact support.");
    assert.equal(r.retryCount, 2);
  });
});

// ---------------------------------------------------------------------------
// Round sorting: active rounds first, then terminal
// ---------------------------------------------------------------------------

describe("buildKeeperStatus — round ordering", () => {
  it("sorts active rounds before terminal ones", async () => {
    const now = TEST_NOW_SECONDS;
    const source = makeSource({
      reader: readerOk({
        status: "Open",
        revealRound: 1_000_000,
        commitDeadline: now + 3600,
        revealDeadline: now + 7200,
        bidders: [],
      }),
      storeRounds: () => [
        { roundId: "10", lastStatus: "Settled", retryCount: 0 } as WatchedRound,
        { roundId: "2", lastStatus: "Open", retryCount: 0 } as WatchedRound,
        { roundId: "9", lastStatus: "Voided", retryCount: 0 } as WatchedRound,
        { roundId: "1", lastStatus: "Open", retryCount: 0 } as WatchedRound,
      ],
    });
    const res = await buildKeeperStatus(source);
    const ids = res.rounds.map((r) => r.roundId);
    // Active first (1, 2), then terminal sorted by id (9, 10)
    assert.deepEqual(ids, ["1", "2", "9", "10"]);
  });
});

// ---------------------------------------------------------------------------
// No secret material leaks
// ---------------------------------------------------------------------------

describe("buildKeeperStatus — no secret material", () => {
  it("does not include any secret-key-shaped fields in the response", async () => {
    const res = await buildKeeperStatus(makeSource());
    const json = JSON.stringify(res);
    assert.doesNotMatch(json, /S[A-Z0-9]{50,}/, "must not contain Stellar secret keys");
    assert.doesNotMatch(json, /secret/i, "must not contain 'secret' substring");
  });
});
