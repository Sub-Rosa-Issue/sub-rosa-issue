// Copyright (c) 2026 Sub Rosa contributors
// Structured progress events for one bidder run.
//
// A demo operator needs to tell a slow appraisal apart from slow preparation or
// a slow commit. The bidder reports each stage as it starts and as it finishes
// or fails. An event carries only the stage, timing and a public outcome code:
// never the mandate, a key, an address, an amount, a URL or an error message.

/** The stages of one run, in execution order. */
export const BIDDER_STAGES = ["prepare", "appraisal", "seal", "commit"] as const;

/**
 * - `prepare`: verify the mandate, read and check the round, check the request.
 * - `appraisal`: pay for and validate the appraisal.
 * - `seal`: size the bid and seal it.
 * - `commit`: final checks and the SDK commit.
 */
export type BidderStage = (typeof BIDDER_STAGES)[number];

/** `"ok"` for a stage that finished, otherwise a short code such as `appraisal_refused:QUOTE_EXPIRED`. */
export type BidderOutcomeCode = string;

export interface BidderStageStarted {
  type: "stage-started";
  stage: BidderStage;
  /** Epoch milliseconds from the run's clock. */
  atMs: number;
}

export interface BidderStageCompleted {
  type: "stage-completed";
  stage: BidderStage;
  atMs: number;
  durationMs: number;
  outcome: "ok";
}

export interface BidderStageFailed {
  type: "stage-failed";
  stage: BidderStage;
  atMs: number;
  durationMs: number;
  outcome: BidderOutcomeCode;
}

export type BidderProgressEvent = BidderStageStarted | BidderStageCompleted | BidderStageFailed;

/**
 * Receives progress events. Whatever it does, including throwing or returning a
 * rejected promise, is ignored by the run, so a broken reporter cannot fail or
 * repeat a bid.
 */
export type BidderProgressCallback = (event: BidderProgressEvent) => void | Promise<void>;

/** One console line for an event, e.g. `[bidder] appraisal: ok in 412 ms`. */
export function formatBidderProgress(event: BidderProgressEvent): string {
  switch (event.type) {
    case "stage-started":
      return `[bidder] ${event.stage}: started`;
    case "stage-completed":
      return `[bidder] ${event.stage}: ok in ${event.durationMs} ms`;
    case "stage-failed":
      return `[bidder] ${event.stage}: failed (${event.outcome}) after ${event.durationMs} ms`;
  }
}

/**
 * A reporter that writes one line per event. `write` defaults to standard
 * output; pass your own to send the lines somewhere else.
 */
export function createConsoleProgressReporter(
  write: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): BidderProgressCallback {
  return (event) => write(formatBidderProgress(event));
}
