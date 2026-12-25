import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
// Autonomous bidder agent — appraisal (x402) → seal → commit.
//
// The agent never uses the principal key on-chain. It verifies its session
// mandate, pays for an appraisal, sizes a bid within the mandate caps, seals with tlock,
// and commits via the SDK using the session secret.

import { Keypair } from "@stellar/stellar-sdk";
import type { Network, SettleResponse } from "@x402/core/types";
import type { Appraisal, AppraisalAttributes, AppraisalRequest } from "@sub-rosa/appraisal-api";
import { createPaidFetch } from "@sub-rosa/appraisal-api";
import { systemClock, type Clock } from "@sub-rosa/time";
import { SubRosaClient, type Round } from "@sub-rosa/sdk";
import {
  generateNonce,
  quicknet,
  sealBid,
  type DrandClient,
} from "@sub-rosa/tlock";

import {
  AppraisalQuoteRefusalError,
  MandateCapError,
  MandateError,
  assertAppraisalQuoteAllowed,
  assertAppraisalRequestBodyAllowed,
  assertAppraisalSpendAllowed,
  assertBidWithinMandate,
  bidFromAppraisal,
  remainingAppraisalSpend,
  stroopsToUsdc,
  usdcToStroops,
  verifySessionMandate,
  type MandateAppraisalQuote,
  type SessionMandate,
} from "./mandate.js";
import type {
  BidderOutcomeCode,
  BidderProgressCallback,
  BidderProgressEvent,
  BidderStage,
} from "./progress.js";

export type AppraisalTimingStatus = "started" | "completed" | "timeout" | "failed";

export interface AppraisalTimingEvent {
  status: AppraisalTimingStatus;
  durationMs?: number;
}

export interface AppraisalLatencySummary {
  version: 1;
  samples: number;
  completed: number;
  incomplete: number;
  timeouts: number;
  durationRangesMs: Record<"<100" | "100-499" | "500-999" | "1000-2499" | ">=2500", number>;
  maxDurationMs: number | null;
}

export class AppraisalLatencyReducer {
  private readonly records: Array<{ durationMs?: number; timedOut: boolean; complete: boolean }> = [];
  constructor(private readonly limit = 1000) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("latency reducer limit must be positive");
  }
  record(event: AppraisalTimingEvent): void {
    const complete = event.status === "completed";
    const timedOut = event.status === "timeout";
    if (event.status === "started") return;
    const durationMs =
      typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
        ? Math.floor(event.durationMs)
        : undefined;
    this.records.push({ durationMs, timedOut, complete });
    if (this.records.length > this.limit) this.records.shift();
  }
  summarize(): AppraisalLatencySummary {
    const ranges: AppraisalLatencySummary["durationRangesMs"] = {
      "<100": 0,
      "100-499": 0,
      "500-999": 0,
      "1000-2499": 0,
      ">=2500": 0,
    };
    let completed = 0;
    let incomplete = 0;
    let timeouts = 0;
    let maxDurationMs: number | null = null;
    for (const record of this.records) {
      if (record.complete) completed++;
      else incomplete++;
      if (record.timedOut) timeouts++;
      if (record.durationMs !== undefined) {
        maxDurationMs = maxDurationMs === null ? record.durationMs : Math.max(maxDurationMs, record.durationMs);
        if (record.durationMs < 100) ranges["<100"]++;
        else if (record.durationMs < 500) ranges["100-499"]++;
        else if (record.durationMs < 1000) ranges["500-999"]++;
        else if (record.durationMs < 2500) ranges["1000-2499"]++;
        else ranges[">=2500"]++;
      }
    }
    return { version: 1, samples: this.records.length, completed, incomplete, timeouts, durationRangesMs: ranges, maxDurationMs };
  }
}

export function createAppraisalLatencyReducer(limit = 1000): AppraisalLatencyReducer {
  return new AppraisalLatencyReducer(limit);
}

export function summarizeAppraisalLatency(events: readonly AppraisalTimingEvent[], limit = 1000): AppraisalLatencySummary {
  const reducer = createAppraisalLatencyReducer(limit);
  for (const event of events) reducer.record(event);
  return reducer.summarize();
}

export interface BidderAgentConfig {
  mandate: SessionMandate;
  sessionSecret: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Full URL to POST /appraise (x402-gated). */
  appraisalUrl: string;
  /** Auditor pubkey (96-byte Soroban G2) all bids in the round seal to. */
  auditorPubkey: Uint8Array;
  /** Drand quicknet round R for this auction. */
  revealRound: number;
  /** Appraisal attributes — each agent can supply its own private view. */
  attributes: AppraisalAttributes;
  /** Expected appraisal payment asset (C...). Falls back to mandate.appraisalAsset. */
  appraisalAsset?: string;
  /** Expected appraisal payment destination (payTo). Falls back to mandate.appraisalPayTo. */
  appraisalPayTo?: string;
  x402Network?: Network;
  drand?: DrandClient;
  log?: (msg: string) => void;
  clock?: Clock;
  /** Optional monotonic clock for appraisal boundary timing. */
  appraisalClock?: Clock;
  /** Optional observer for secret-free appraisal timing boundaries. */
  appraisalTimingSink?: (event: AppraisalTimingEvent) => void;
  /** Optional appraisal call timeout in milliseconds. */
  appraisalTimeoutMs?: number;
  /**
   * Observes the SDK commit call. Emits `pending` right before the SDK call,
   * then exactly one of `committed` (the SDK call resolved) or `failed`.
   */
  onCommitStatus?: (outcome: AgentCommitOutcome) => void;
  /**
   * Observes the run stage by stage (`prepare`, `appraisal`, `seal`, `commit`):
   * one started event, then one completed or failed event for each stage that
   * runs. Events carry only the stage, timing from `clock` and a public outcome
   * code. A reporter that throws or rejects is ignored; it cannot fail, retry
   * or repeat the run.
   */
  onProgress?: BidderProgressCallback;
}

/** Commit status for one bidder, derived only from the SDK `commit` result. */
export type AgentCommitOutcome =
  | { status: "pending"; bidder: string }
  | { status: "committed"; bidder: string }
  | { status: "failed"; bidder: string; code: string };

/** Stable, secret-free code for an SDK commit failure (error class plus contract code when known). */
export function commitErrorCode(error: unknown): string {
  if (error instanceof Error) {
    const contractCode = (error as { contractErrorCode?: unknown }).contractErrorCode;
    const base = error.name;
    if (base !== "SubRosaPreflightError" && base !== "SubRosaSubmitError" && base !== "SubRosaTransactionError") return "CommitError";
    return typeof contractCode === "number" && PUBLIC_CONTRACT_CODES.has(contractCode)
      ? `${base}#${contractCode}` : base;
  }
  return "CommitError";
}

export interface BidderAgentResult {
  bidder: string;
  bidValue: bigint;
  escrow: bigint;
  auditorBlob: Uint8Array;
  appraisal: Appraisal;
  appraisalSettlement?: SettleResponse;
  inputsHash: string;
  commit: AgentCommitOutcome;
}

function appraisalRequest(mandate: SessionMandate, attributes: AppraisalAttributes): AppraisalRequest {
  return {
    itemRef: mandate.itemRef,
    basePrice: mandate.basePriceUsdc,
    category: mandate.category,
    attributes,
  };
}

export interface BidderDependencies {
  createClient: (options: ConstructorParameters<typeof SubRosaClient>[0]) => Pick<SubRosaClient, "getRound" | "commit">;
  createPaidFetch: typeof createPaidFetch;
  sealBid: typeof sealBid;
}

const defaultDependencies: BidderDependencies = {
  createClient: (options) => new SubRosaClient(options),
  createPaidFetch,
  sealBid,
};

export interface MandateAppraisalResult {
  label: string;
  suggestedMaxBid: number;
}

export type MandateBindingRestriction =
  | "mandate-expired"
  | "commit-deadline-passed"
  | "appraisal-spend-exhausted"
  | "max-bid"
  | "none";

export interface MandateScenarioPreview {
  label: string;
  proposedBidStroops: bigint;
  permittedBidStroops: bigint;
  remainingAppraisalAllowanceStroops: bigint;
  bindingRestriction: MandateBindingRestriction;
}

export interface PreviewMandateScenariosParams {
  mandate: SessionMandate;
  now: number;
  spentSoFarStroops: bigint;
  appraisalResults: readonly MandateAppraisalResult[];
}

/**
 * Preview independent appraisal scenarios without wallet, payment, sealing or
 * transaction side effects. Each scenario uses the supplied prior spend.
 */
export function previewMandateScenarios({
  mandate,
  now,
  spentSoFarStroops,
  appraisalResults,
}: PreviewMandateScenariosParams): MandateScenarioPreview[] {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new MandateError("preview now must be a non-negative safe integer");
  }

  const remainingAllowance = remainingAppraisalSpend(mandate, spentSoFarStroops);
  const appraisalPrice = BigInt(mandate.appraisalPriceStroops);

  return appraisalResults.map((result) => {
    const proposedBid = usdcToStroops(result.suggestedMaxBid);
    let permittedBid = bidFromAppraisal(result.suggestedMaxBid, mandate).bidValue;
    let bindingRestriction: MandateBindingRestriction = "none";

    if (now > mandate.expiresAt) {
      permittedBid = 0n;
      bindingRestriction = "mandate-expired";
    } else if (now > mandate.commitDeadline) {
      permittedBid = 0n;
      bindingRestriction = "commit-deadline-passed";
    } else {
      try {
        assertAppraisalSpendAllowed(mandate, appraisalPrice, spentSoFarStroops);
      } catch (error) {
        if (!(error instanceof MandateCapError)) throw error;
        permittedBid = 0n;
        bindingRestriction = "appraisal-spend-exhausted";
      }
    }

    if (bindingRestriction === "none" && proposedBid > BigInt(mandate.maxBidStroops)) {
      bindingRestriction = "max-bid";
    }

    return {
      label: result.label,
      proposedBidStroops: proposedBid,
      permittedBidStroops: permittedBid,
      remainingAppraisalAllowanceStroops: remainingAllowance,
      bindingRestriction,
    };
  });
}

function assertCommitEligible(round: Round, roundId: bigint, clock: Clock): void {
  if (round.status.tag !== "Open") {
    throw new Error(`round ${roundId} is not open for commits (status=${round.status.tag})`);
  }
  const now = clock.nowSeconds();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid commit eligibility clock");
  if (BigInt(now) >= round.commit_deadline) {
    throw new Error(`round ${roundId} commit deadline has passed`);
  }
}

// Public binding codes plus the existing preflight code used by the agent.
const PUBLIC_CONTRACT_CODES = new Set([1, 2, 3, 4, 7, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
const PUBLIC_QUOTE_CODES = new Set([
  "QUOTE_EXCEEDS_CAP", "QUOTE_SPEND_EXCEEDED", "QUOTE_ASSET_MISMATCH",
  "QUOTE_DESTINATION_MISMATCH", "QUOTE_EXPIRED", "QUOTE_INVALID",
  "QUOTE_BODY_EMPTY", "QUOTE_BODY_OVERSIZED", "QUOTE_BODY_CREDENTIALS",
]);

/**
 * Public, secret-free outcome code for a stage failure. Never uses the error
 * message. Mandate refusals get their own codes, the commit stage keeps the SDK
 * code from `commitErrorCode`, and unknown failures get a fixed fallback.
 */
export function bidderOutcomeCode(stage: BidderStage, error: unknown): BidderOutcomeCode {
  if (error instanceof AppraisalQuoteRefusalError && PUBLIC_QUOTE_CODES.has(error.code)) return `appraisal_refused:${error.code}`;
  if (error instanceof MandateCapError) return "mandate_cap_refused";
  if (error instanceof MandateError) return "mandate_invalid";
  if (stage === "commit") return commitErrorCode(error);
  if (error instanceof TypeError) return "TypeError";
  return "unexpected_error";
}

/**
 * Wraps each stage so it reports start, completion or failure, then returns
 * the stage's value or rethrows its error unchanged. Reporter failures are
 * swallowed: the run, and in particular the payment, must not depend on them.
 */
function createStageRunner(
  onProgress: BidderProgressCallback | undefined,
  clock: Clock,
  log: (msg: string) => void,
) {
  let noted = false;
  const noteReporterFailure = () => {
    if (noted) return;
    noted = true;
    try {
      log("progress reporter failed; ignoring it");
    } catch {
      // The log sink is as unreliable as the reporter; nothing more to do.
    }
  };
  const emit = (event: BidderProgressEvent) => {
    if (!onProgress) return;
    try {
      const pending: unknown = onProgress(Object.freeze(event));
      if (pending && typeof (pending as PromiseLike<unknown>).then === "function") {
        (pending as PromiseLike<unknown>).then(undefined, noteReporterFailure);
      }
    } catch {
      noteReporterFailure();
    }
  };

  return async function runStage<T>(stage: BidderStage, body: () => Promise<T> | T): Promise<T> {
    const startedAt = clock.nowMs();
    emit({ type: "stage-started", stage, atMs: startedAt });
    try {
      const value = await body();
      const atMs = clock.nowMs();
      emit({
        type: "stage-completed",
        stage,
        atMs,
        durationMs: Math.max(0, atMs - startedAt),
        outcome: "ok",
      });
      return value;
    } catch (error) {
      const atMs = clock.nowMs();
      emit({
        type: "stage-failed",
        stage,
        atMs,
        durationMs: Math.max(0, atMs - startedAt),
        outcome: bidderOutcomeCode(stage, error),
      });
      throw error;
    }
  };
}

/** Run one autonomous bid: verify mandate → pay appraisal → seal → commit. */
export async function runBidderAgent(config: BidderAgentConfig, dependencies: BidderDependencies = defaultDependencies): Promise<BidderAgentResult> {
  const clock = config.clock ?? systemClock;
  const log = config.log ?? (() => {});
  const runStage = createStageRunner(config.onProgress, clock, log);

  const prepared = await runStage("prepare", async () => {
    const roundId = BigInt(config.mandate.roundId);
    const sessionKp = Keypair.fromSecret(config.sessionSecret);
    if (sessionKp.publicKey() !== config.mandate.sessionKey) {
      throw new Error("sessionSecret does not match mandate.sessionKey");
    }

    verifySessionMandate(config.mandate, {
      contractId: config.mandate.contractId,
      roundId,
      clock,
    });

    const reader = dependencies.createClient({
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
      contractId: config.mandate.contractId,
      publicKey: config.mandate.principal,
    });
    const round = await reader.getRound(roundId);
    assertCommitEligible(round, roundId, clock);
    if (!Number.isSafeInteger(config.revealRound) || config.revealRound < 1 ||
        round.reveal_round < 1n || round.reveal_round > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("reveal round must be a positive safe integer for tlock");
    }
    if (BigInt(config.revealRound) !== round.reveal_round) {
      throw new Error("reveal round mismatch with authoritative round");
    }
    if (config.auditorPubkey.length !== round.auditor_pubkey.length ||
        !config.auditorPubkey.every((byte, index) => byte === round.auditor_pubkey[index])) {
      throw new Error("auditor public key mismatch with authoritative round");
    }
    const revealRound = Number(round.reveal_round);
    const auditorPublicKey = new Uint8Array(round.auditor_pubkey);

    const req = appraisalRequest(config.mandate, config.attributes);
    const quotedPrice = BigInt(config.mandate.appraisalPriceStroops);
    assertAppraisalSpendAllowed(config.mandate, quotedPrice, 0n);

    const requestBody = JSON.stringify(req);
    // Fail closed before any payment: empty/oversized/credential-like bodies
    // throw a typed refusal the keeper trace can show — no transfer happens.
    assertAppraisalRequestBodyAllowed(requestBody);

    return { roundId, sessionKp, reader, revealRound, auditorPublicKey, quotedPrice, requestBody };
  });
  const { roundId, sessionKp, reader, revealRound, auditorPublicKey, quotedPrice, requestBody } = prepared;

  const expectedAsset = config.appraisalAsset ?? config.mandate.appraisalAsset;
  const expectedDestination = config.appraisalPayTo ?? config.mandate.appraisalPayTo;

  log(`paying appraisal (${stroopsToUsdc(quotedPrice)} USDC)…`);
  const paidFetch = dependencies.createPaidFetch({
    secret: config.sessionSecret,
    network: config.x402Network ?? "stellar:testnet",
    rpcUrl: config.rpcUrl,
    expectedQuote: {
      ...(expectedAsset !== undefined ? { asset: expectedAsset } : {}),
      ...(expectedDestination !== undefined ? { destination: expectedDestination } : {}),
      maxAmountStroops: quotedPrice,
      nowSeconds: clock.nowSeconds(),
    },
  });
  const appraisalClock = config.appraisalClock ?? clock;
  const timingSink = config.appraisalTimingSink;
  const timingStart = appraisalClock.nowMs();
  timingSink?.({ status: "started" });
  let timedOut = false;
  const call = paidFetch<{ appraisal: Appraisal; quote?: MandateAppraisalQuote }>(config.appraisalUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: requestBody,
  });
  let paid: Awaited<typeof call>;
  try {
    if (config.appraisalTimeoutMs !== undefined) {
      if (!Number.isFinite(config.appraisalTimeoutMs) || config.appraisalTimeoutMs < 1) {
        throw new Error("appraisal timeout must be a positive milliseconds value");
      }
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          reject(new Error("appraisal timed out"));
        }, config.appraisalTimeoutMs);
      });
      paid = await Promise.race([call, timeout]).finally(() => {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      });
    } else {
      paid = await call;
    }
  } catch (error) {
    const durationMs = Math.max(0, Math.floor(appraisalClock.nowMs() - timingStart));
    timingSink?.(timedOut
      ? { status: "timeout", durationMs }
      : { status: "failed", durationMs });
    throw error;
  }
  const durationMs = Math.max(0, Math.floor(appraisalClock.nowMs() - timingStart));
  timingSink?.({ status: paid.status === 200 ? "completed" : "failed", durationMs });
  if (paid.status !== 200 || !paid.body.appraisal) {
    throw new Error("appraisal failed", { cause: normalizeError(paid.body, { status: paid.status }) });
  }
  const appraisal = paid.body.appraisal;
  if (appraisal.itemRef !== config.mandate.itemRef) {
    throw new Error("appraisal itemRef mismatch");
  }
  // Bind the settled quote (when the server echoes one) to the mandate before
  // sealing: a drifted asset/amount/destination/expiry refuses the bid even
  // though the payment already settled — the refusal is typed for traces.
  if (paid.body.quote) {
    assertAppraisalQuoteAllowed(config.mandate, paid.body.quote, {
      spentSoFarStroops: 0n,
      clock,
      ...(expectedAsset !== undefined ? { expectedAsset } : {}),
      ...(expectedDestination !== undefined ? { expectedDestination } : {}),
    });
    const paid = await paidFetch<{ appraisal: Appraisal; quote?: MandateAppraisalQuote }>(config.appraisalUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
    });
    if (paid.status !== 200 || !paid.body.appraisal) {
      throw new Error("appraisal failed", { cause: normalizeError(paid.body, { status: paid.status }) });
    }
    const appraisal = paid.body.appraisal;
    if (appraisal.itemRef !== config.mandate.itemRef) {
      throw new Error("appraisal itemRef mismatch");
    }
    // Bind the settled quote (when the server echoes one) to the mandate before
    // sealing: a drifted asset/amount/destination/expiry refuses the bid even
    // though the payment already settled — the refusal is typed for traces.
    if (paid.body.quote) {
      assertAppraisalQuoteAllowed(config.mandate, paid.body.quote, {
        spentSoFarStroops: 0n,
        clock,
        ...(expectedAsset !== undefined ? { expectedAsset } : {}),
        ...(expectedDestination !== undefined ? { expectedDestination } : {}),
      });
    }
    return { paid, appraisal };
  });

  const { bidValue, escrow, sealed } = await runStage("seal", async () => {
    const { bidValue, escrow } = bidFromAppraisal(appraisal.suggestedMaxBid, config.mandate);
    assertBidWithinMandate(config.mandate, bidValue, escrow);
    log(`appraisal -> bid ${stroopsToUsdc(bidValue)} USDC (escrow ${stroopsToUsdc(escrow)})`);

    assertCommitEligible(await reader.getRound(roundId), roundId, clock);
    const drand = config.drand ?? quicknet();
    const nonce = generateNonce();
    const sealed = await dependencies.sealBid({
      contractId: config.mandate.contractId,
      bidderId: sessionKp.publicKey(),
      value: bidValue,
      nonce,
      round: revealRound,
      revealRound,
      client: drand,
      identity: new TextEncoder().encode(`agent:${sessionKp.publicKey()}`),
      auditorPublicKey,
    });
    return { bidValue, escrow, sealed };
  });

  const commit = await runStage("commit", async () => {
    const bidder = dependencies.createClient({
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
      contractId: config.mandate.contractId,
      secretKey: config.sessionSecret,
    });
    // Sealing and simulation may consume the remaining window; the contract is final authority.
    assertCommitEligible(await reader.getRound(roundId), roundId, clock);
    verifySessionMandate(config.mandate, { clock, roundId, contractId: config.mandate.contractId });
    const bidderAddress = sessionKp.publicKey();
    const report = config.onCommitStatus ?? (() => {});
    report({ status: "pending", bidder: bidderAddress });
    try {
      await bidder.commit({ roundId, sealed, escrow });
    } catch (error) {
      report({ status: "failed", bidder: bidderAddress, code: commitErrorCode(error) });
      throw error;
    }
    const committed: AgentCommitOutcome = { status: "committed", bidder: bidderAddress };
    report(committed);
    log(`committed sealed bid for round ${roundId}`);
    return committed;
  });

  return {
    bidder: sessionKp.publicKey(),
    bidValue,
    escrow,
    auditorBlob: sealed.auditorBlob,
    appraisal,
    appraisalSettlement: paid.settlement,
    inputsHash: appraisal.inputsHash,
    commit,
  };
}
