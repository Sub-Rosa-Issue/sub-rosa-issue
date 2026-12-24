// Copyright (c) 2026 Sub Rosa contributors
// Structured progress events for runBidderAgent — stubbed dependencies only.
import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";

import { Keypair } from "@stellar/stellar-sdk";
import { createFakeTime } from "@sub-rosa/time";
import { APPRAISAL_MODEL } from "@sub-rosa/appraisal-api";
import type { Round } from "@sub-rosa/sdk";

import {
  bidderOutcomeCode,
  runBidderAgent,
  type BidderAgentConfig,
  type BidderDependencies,
} from "./bidder.js";
import { AppraisalQuoteRefusalError, MandateCapError, MandateError, createSessionMandate, usdcToStroops } from "./mandate.js";
import {
  BIDDER_STAGES,
  createConsoleProgressReporter,
  formatBidderProgress,
  type BidderProgressEvent,
} from "./progress.js";

const ASSET = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PAY_TO = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Time each stub takes, so the stage durations are known exactly. */
const COST = { getRound: 10, payment: 400, seal: 250, commit: 1500 } as const;

function fixture(options: { quote?: Partial<{ asset: string; amount: string; destination: string; expiresAt: number }> } = {}) {
  const { clock } = createFakeTime(1_700_000_000_000);
  const now = clock.nowSeconds();
  const { mandate, sessionSecret } = createSessionMandate({
    principalSecret: Keypair.random().secret(),
    contractId: "C".repeat(56),
    roundId: 7n,
    itemRef: "sub-rosa://private-item",
    basePriceUsdc: 100,
    category: "rfp",
    maxBidStroops: usdcToStroops(200),
    maxEscrowStroops: usdcToStroops(200),
    maxAppraisalSpendStroops: usdcToStroops(1),
    appraisalPriceStroops: usdcToStroops(0.1),
    appraisalAsset: ASSET,
    appraisalPayTo: PAY_TO,
    commitDeadline: now + 3600,
    clock,
  });
  const config: BidderAgentConfig = {
    mandate,
    sessionSecret,
    clock,
    rpcUrl: "https://rpc.private.invalid",
    networkPassphrase: "test",
    appraisalUrl: "https://appraisal.private.invalid/appraise",
    auditorPubkey: new Uint8Array(96).fill(7),
    revealRound: 123,
    attributes: { internalNote: "do-not-leak" } as never,
    appraisalAsset: ASSET,
    appraisalPayTo: PAY_TO,
  };
  const round = {
    status: { tag: "Open", values: undefined },
    commit_deadline: BigInt(now + 3600),
    reveal_round: 123n,
    auditor_pubkey: Buffer.from(config.auditorPubkey),
  } as Round;
  const calls = { paid: 0, sealed: 0, committed: 0 };
  /** Every dependency call and every progress event, in the order they happened. */
  const timeline: string[] = [];
  const quote = {
    asset: ASSET,
    amount: String(usdcToStroops(0.1)),
    destination: PAY_TO,
    expiresAt: now + 600,
    ...options.quote,
  };
  let commitBehaviour: () => Promise<void> = async () => {};
  let appraisalStatus = 200;
  const deps: BidderDependencies = {
    createClient: () => ({
      getRound: async () => {
        timeline.push("getRound");
        clock.advance(COST.getRound);
        return round;
      },
      commit: async () => {
        timeline.push("commit");
        calls.committed++;
        clock.advance(COST.commit);
        await commitBehaviour();
      },
    }),
    createPaidFetch: () =>
      (async <T>() => {
        timeline.push("payment");
        calls.paid++;
        clock.advance(COST.payment);
        return {
          status: appraisalStatus,
          body: {
            appraisal: {
              model: APPRAISAL_MODEL,
              itemRef: mandate.itemRef,
              inputsHash: "hash",
              fairValue: 50,
              low: 40,
              high: 60,
              confidence: 0.8,
              suggestedMaxBid: 50,
              rationale: [],
            },
            quote,
          } as T,
        };
      }) as ReturnType<BidderDependencies["createPaidFetch"]>,
    sealBid: (async () => {
      timeline.push("seal");
      calls.sealed++;
      clock.advance(COST.seal);
      return { commitment: new Uint8Array(32), ciphertext: new Uint8Array(4), auditorBlob: new Uint8Array(4) };
    }) as unknown as BidderDependencies["sealBid"],
  };
  const events: BidderProgressEvent[] = [];
  const onProgress = (event: BidderProgressEvent) => {
    events.push(event);
    timeline.push(`${event.type}:${event.stage}`);
  };
  return {
    config,
    deps,
    calls,
    events,
    timeline,
    clock,
    round,
    onProgress,
    failCommitWith(error: Error) {
      commitBehaviour = async () => {
        throw error;
      };
    },
    setAppraisalStatus(status: number) {
      appraisalStatus = status;
    },
  };
}

const START = 1_700_000_000_000;

describe("progress events for a successful run", () => {
  test("report each stage as started then completed, in order, with exact timing from the injected clock", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;

    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(f.events, [
      { type: "stage-started", stage: "prepare", atMs: START },
      { type: "stage-completed", stage: "prepare", atMs: START + 10, durationMs: 10, outcome: "ok" },
      { type: "stage-started", stage: "appraisal", atMs: START + 10 },
      { type: "stage-completed", stage: "appraisal", atMs: START + 410, durationMs: 400, outcome: "ok" },
      { type: "stage-started", stage: "seal", atMs: START + 410 },
      { type: "stage-completed", stage: "seal", atMs: START + 670, durationMs: 260, outcome: "ok" },
      { type: "stage-started", stage: "commit", atMs: START + 670 },
      { type: "stage-completed", stage: "commit", atMs: START + 2180, durationMs: 1510, outcome: "ok" },
    ]);
    assert.deepEqual(BIDDER_STAGES, ["prepare", "appraisal", "seal", "commit"]);
  });

  test("the appraisal delay is separate from preparation and commit delays", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    await runBidderAgent(f.config, f.deps);

    const duration = (stage: string) =>
      f.events.find((e) => e.stage === stage && e.type === "stage-completed" && "durationMs" in e)!;
    assert.equal((duration("appraisal") as { durationMs: number }).durationMs, COST.payment);
    assert.equal((duration("prepare") as { durationMs: number }).durationMs, COST.getRound);
    assert.equal((duration("commit") as { durationMs: number }).durationMs, COST.getRound + COST.commit);
  });

  test("each stage brackets its own work: the payment happens inside the appraisal stage", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(f.timeline, [
      "stage-started:prepare",
      "getRound",
      "stage-completed:prepare",
      "stage-started:appraisal",
      "payment",
      "stage-completed:appraisal",
      "stage-started:seal",
      "getRound",
      "seal",
      "stage-completed:seal",
      "stage-started:commit",
      "getRound",
      "commit",
      "stage-completed:commit",
    ]);
  });

  test("events hold only the stage, timing and an outcome code, and nothing sensitive", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    await runBidderAgent(f.config, f.deps);

    const allowed: Record<string, string[]> = {
      "stage-started": ["atMs", "stage", "type"],
      "stage-completed": ["atMs", "durationMs", "outcome", "stage", "type"],
      "stage-failed": ["atMs", "durationMs", "outcome", "stage", "type"],
    };
    for (const event of f.events) {
      assert.deepEqual(Object.keys(event).sort(), allowed[event.type]);
    }
    const text = JSON.stringify(f.events);
    for (const secret of [
      f.config.sessionSecret,
      f.config.mandate.sessionKey,
      f.config.mandate.principal,
      f.config.mandate.contractId,
      f.config.mandate.itemRef,
      f.config.mandate.signature,
      "private.invalid",
      "do-not-leak",
      ASSET,
      PAY_TO,
      "hash",
    ]) {
      assert.ok(!text.includes(secret), `events must not contain ${secret.slice(0, 12)}`);
    }
    assert.ok(Object.isFrozen(f.events[0]), "a reporter cannot change an event");
  });

  test("running with a reporter does not change the result or the order of the work", async () => {
    const plain = fixture();
    const observed = fixture();
    observed.config.onProgress = observed.onProgress;

    const a = await runBidderAgent(plain.config, plain.deps);
    const b = await runBidderAgent(observed.config, observed.deps);

    assert.deepEqual(Object.keys(b), Object.keys(a));
    assert.equal(b.bidValue, a.bidValue);
    assert.equal(b.escrow, a.escrow);
    assert.deepEqual(b.commit, { status: "committed", bidder: observed.config.mandate.sessionKey });
    assert.deepEqual(observed.calls, plain.calls);
    const work = (t: string[]) => t.filter((entry) => !entry.startsWith("stage-"));
    assert.deepEqual(work(observed.timeline), work(plain.timeline));
  });

  test("each dependency is called once and the reporter is called once per event", async () => {
    const f = fixture();
    let reported = 0;
    f.config.onProgress = () => {
      reported++;
    };
    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
    assert.equal(reported, 8);
  });

  for (const failing of [false, true]) {
    test(`a clock that runs backwards never produces a negative duration (${failing ? "failed" : "completed"} stages)`, async () => {
      const f = fixture();
      f.config.onProgress = f.onProgress;
      if (failing) f.failCommitWith(new Error("commit failed"));
      let t = START;
      f.config.clock = {
        nowMs: () => (t -= 1),
        nowSeconds: () => Math.floor(START / 1000),
        toISOString: () => "1970-01-01T00:00:00.000Z",
      };

      await runBidderAgent(f.config, f.deps).catch(() => undefined);

      const timed = f.events.filter((e) => e.type !== "stage-started");
      assert.equal(timed.length, 4);
      for (const event of timed) {
        assert.ok("durationMs" in event && event.durationMs === 0);
      }
      assert.equal(timed[3].type, failing ? "stage-failed" : "stage-completed");
    });
  }
});

describe("progress events when a stage refuses or fails", () => {
  test("a refused quote fails the appraisal stage with a refusal code, and nothing is sealed or committed", async () => {
    const f = fixture({ quote: { asset: "CDIFFERENT" } });
    f.config.onProgress = f.onProgress;

    await assert.rejects(
      runBidderAgent(f.config, f.deps),
      (e: unknown) => e instanceof AppraisalQuoteRefusalError && e.code === "QUOTE_ASSET_MISMATCH",
    );

    assert.deepEqual(
      f.events.map((e) => [e.type, e.stage, "outcome" in e ? e.outcome : undefined]),
      [
        ["stage-started", "prepare", undefined],
        ["stage-completed", "prepare", "ok"],
        ["stage-started", "appraisal", undefined],
        ["stage-failed", "appraisal", "appraisal_refused:QUOTE_ASSET_MISMATCH"],
      ],
    );
    assert.deepEqual(f.calls, { paid: 1, sealed: 0, committed: 0 });
    const failed = f.events[3];
    assert.equal(failed.type === "stage-failed" && failed.durationMs, COST.payment);
    assert.ok(!JSON.stringify(f.events).includes("CDIFFERENT"));
  });

  test("a failed commit fails the commit stage with the SDK code and not its message", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    f.failCommitWith(
      Object.assign(new Error("contract rejected the bid from GSECRETBIDDER"), {
        name: "SubRosaPreflightError",
        contractErrorCode: 7,
      }),
    );

    await assert.rejects(runBidderAgent(f.config, f.deps), /contract rejected/);

    const last = f.events[f.events.length - 1];
    assert.deepEqual(last, {
      type: "stage-failed",
      stage: "commit",
      atMs: START + 2180,
      durationMs: 1510,
      outcome: "SubRosaPreflightError#7",
    });
    assert.deepEqual(
      f.events.slice(0, -1).map((e) => `${e.type}:${e.stage}`),
      [
        "stage-started:prepare",
        "stage-completed:prepare",
        "stage-started:appraisal",
        "stage-completed:appraisal",
        "stage-started:seal",
        "stage-completed:seal",
        "stage-started:commit",
      ],
    );
    assert.ok(!JSON.stringify(f.events).includes("GSECRETBIDDER"));
    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
  });

  test("custom error names never reach progress events or cause retries", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    const custom = Object.assign(new Error("rejected"), { name: "PrivateCustomerValue" });
    f.failCommitWith(custom);
    await assert.rejects(runBidderAgent(f.config, f.deps), /rejected/);
    const last = f.events[f.events.length - 1];
    assert.ok(last && last.type === "stage-failed");
    assert.equal(last.outcome, "CommitError");
    assert.equal(bidderOutcomeCode("seal", custom), "unexpected_error");
    assert.ok(!JSON.stringify(f.events).includes("PrivateCustomerValue"));
    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
  });

  test("a failure in preparation stops before any payment", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    f.round.status = { tag: "Revealing", values: undefined };

    await assert.rejects(runBidderAgent(f.config, f.deps), /not open/);

    assert.deepEqual(
      f.events.map((e) => `${e.type}:${e.stage}:${"outcome" in e ? e.outcome : ""}`),
      ["stage-started:prepare:", "stage-failed:prepare:unexpected_error"],
    );
    assert.deepEqual(f.calls, { paid: 0, sealed: 0, committed: 0 });
  });

  test("an appraisal that is not paid for fails that stage, not the whole run silently", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    f.setAppraisalStatus(500);

    await assert.rejects(runBidderAgent(f.config, f.deps), /appraisal failed/);

    const last = f.events[f.events.length - 1];
    assert.equal(last.type, "stage-failed");
    assert.equal(last.stage, "appraisal");
    assert.equal(f.calls.sealed, 0);
  });

  test("the original error is rethrown unchanged", async () => {
    const f = fixture();
    f.config.onProgress = f.onProgress;
    const boom = new TypeError("boom");
    f.failCommitWith(boom);

    await assert.rejects(runBidderAgent(f.config, f.deps), (e: unknown) => e === boom);
  });
});

describe("a failing reporter never changes or repeats the run", () => {
  test("a reporter that throws on every event still gets one payment, one seal and one commit", async () => {
    const f = fixture();
    let reported = 0;
    f.config.onProgress = () => {
      reported++;
      throw new Error("reporter is broken");
    };

    const result = await runBidderAgent(f.config, f.deps);

    assert.equal(result.commit.status, "committed");
    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
    assert.equal(reported, 8, "it keeps being called, and keeps failing harmlessly");
  });

  test("a reporter that rejects asynchronously is ignored too", async () => {
    const f = fixture();
    f.config.onProgress = async () => {
      throw new Error("async reporter is broken");
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const result = await runBidderAgent(f.config, f.deps);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(result.commit.status, "committed");
      assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a reporter that fails at the moment the payment completes does not fail or repeat the payment", async () => {
    const f = fixture();
    f.config.onProgress = (event) => {
      f.onProgress(event);
      if (event.type === "stage-completed" && event.stage === "appraisal") throw new Error("boom");
    };

    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
    assert.equal(f.events.length, 8);
  });

  test("a caller that retries on error still pays once when only the reporter is broken", async () => {
    const f = fixture();
    f.config.onProgress = () => {
      throw new Error("reporter is broken");
    };

    let attempts = 0;
    for (; attempts < 3; attempts += 1) {
      try {
        await runBidderAgent(f.config, f.deps);
        break;
      } catch {
        // a naive caller retrying the whole run
      }
    }

    assert.equal(attempts, 0);
    assert.equal(f.calls.paid, 1);
  });

  test("a reporter failure does not hide the real failure of a stage", async () => {
    const f = fixture();
    f.config.onProgress = () => {
      throw new Error("reporter is broken");
    };
    f.failCommitWith(new RangeError("the real problem"));

    await assert.rejects(runBidderAgent(f.config, f.deps), /the real problem/);
  });

  test("a reporter that tries to change an event cannot, and the run is unaffected", async () => {
    const f = fixture();
    f.config.onProgress = (event) => {
      (event as { stage: string }).stage = "tampered";
    };

    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
  });

  test("the failure is noted once through the log, and a log that also throws is harmless", async () => {
    const f = fixture();
    const lines: string[] = [];
    f.config.log = (message) => {
      lines.push(message);
    };
    f.config.onProgress = () => {
      throw new Error("reporter is broken");
    };
    await runBidderAgent(f.config, f.deps);
    assert.equal(lines.filter((l) => l === "progress reporter failed; ignoring it").length, 1);

    const g = fixture();
    g.config.log = () => {
      throw new Error("log is broken");
    };
    g.config.onProgress = () => {
      throw new Error("reporter is broken");
    };
    // The existing log calls in the run are not guarded, so check the guard alone
    // by using a log that only throws on the reporter note.
    g.config.log = (message) => {
      if (message.startsWith("progress reporter")) throw new Error("log is broken");
    };
    await runBidderAgent(g.config, g.deps);
    assert.deepEqual(g.calls, { paid: 1, sealed: 1, committed: 1 });
  });
});

describe("outcome codes", () => {
  const quoteRefusal = new AppraisalQuoteRefusalError("QUOTE_EXPIRED", "expired at 123 for GSECRET");

  test("refusals have their own codes and never carry the message", () => {
    assert.equal(bidderOutcomeCode("appraisal", quoteRefusal), "appraisal_refused:QUOTE_EXPIRED");
    assert.equal(bidderOutcomeCode("seal", new MandateCapError("bid 5 over cap for GSECRET")), "mandate_cap_refused");
    assert.equal(bidderOutcomeCode("prepare", new MandateError("mandate expired GSECRET")), "mandate_invalid");
  });

  test("the commit stage keeps the SDK error code", () => {
    const sdkError = Object.assign(new Error("m"), { name: "SubRosaSubmitError", contractErrorCode: 12 });
    assert.equal(bidderOutcomeCode("commit", sdkError), "SubRosaSubmitError#12");
    assert.equal(bidderOutcomeCode("commit", new Error("plain")), "CommitError");
  });

  test("other stages use the error class name only when it is a plain identifier", () => {
    assert.equal(bidderOutcomeCode("seal", new TypeError("x")), "TypeError");
    assert.equal(bidderOutcomeCode("seal", new Error("x")), "unexpected_error");
    assert.equal(bidderOutcomeCode("seal", Object.assign(new Error("x"), { name: "bad name <script> GSECRET" })), "unexpected_error");
    assert.equal(bidderOutcomeCode("seal", Object.assign(new Error("x"), { name: "A".repeat(80) })), "unexpected_error");
    assert.equal(bidderOutcomeCode("seal", "a string was thrown"), "unexpected_error");
    assert.equal(bidderOutcomeCode("seal", undefined), "unexpected_error");
  });
});

describe("console reporter", () => {
  test("formats one line per event", () => {
    assert.equal(
      formatBidderProgress({ type: "stage-started", stage: "appraisal", atMs: 1 }),
      "[bidder] appraisal: started",
    );
    assert.equal(
      formatBidderProgress({ type: "stage-completed", stage: "appraisal", atMs: 9, durationMs: 412, outcome: "ok" }),
      "[bidder] appraisal: ok in 412 ms",
    );
    assert.equal(
      formatBidderProgress({
        type: "stage-failed",
        stage: "commit",
        atMs: 9,
        durationMs: 1510,
        outcome: "SubRosaPreflightError#7",
      }),
      "[bidder] commit: failed (SubRosaPreflightError#7) after 1510 ms",
    );
  });

  test("writes the lines of a whole run through the injected writer", async () => {
    const f = fixture();
    const lines: string[] = [];
    f.config.onProgress = createConsoleProgressReporter((line) => lines.push(line));

    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(lines, [
      "[bidder] prepare: started",
      "[bidder] prepare: ok in 10 ms",
      "[bidder] appraisal: started",
      "[bidder] appraisal: ok in 400 ms",
      "[bidder] seal: started",
      "[bidder] seal: ok in 260 ms",
      "[bidder] commit: started",
      "[bidder] commit: ok in 1510 ms",
    ]);
  });

  test("defaults to standard output", () => {
    const write = mock.method(process.stdout, "write", () => true);
    try {
      createConsoleProgressReporter()({ type: "stage-started", stage: "seal", atMs: 1 });
      assert.equal(write.mock.callCount(), 1);
      assert.equal(write.mock.calls[0].arguments[0], "[bidder] seal: started\n");
    } finally {
      write.mock.restore();
    }
  });

  test("a writer that throws cannot break the run", async () => {
    const f = fixture();
    f.config.onProgress = createConsoleProgressReporter(() => {
      throw new Error("stdout closed");
    });

    await runBidderAgent(f.config, f.deps);

    assert.deepEqual(f.calls, { paid: 1, sealed: 1, committed: 1 });
  });
});
