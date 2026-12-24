// Copyright (c) 2026 Sub Rosa contributors
//
// Local-only dashboard snapshot import.
//
// A saved dashboard response is untrusted input: it may be huge, malformed, or
// carry bid values that were sealed when the snapshot was recorded. This module
// bounds the file, runs the regular dashboard validator, and masks every value
// that was not public at the recorded round status before the UI sees it.

import {
  assertDashboardData,
  DashboardDataHealthCheckError,
} from "./fixture-health-check";
import type { DashboardData, RoundStatus } from "./types";

/** A single saved dashboard response may be at most 512 KiB. */
export const MAX_DASHBOARD_SNAPSHOT_BYTES = 512 * 1024;

export type DashboardSnapshotImportErrorCode =
  | "too_large"
  | "invalid_json"
  | "invalid_schema";

export class DashboardSnapshotImportError extends Error {
  readonly name = "DashboardSnapshotImportError";

  constructor(
    readonly code: DashboardSnapshotImportErrorCode,
    message: string,
    readonly issues: string[] = [],
  ) {
    super(message);
  }
}

function assertWithinBounds(byteLength: number): void {
  if (byteLength > MAX_DASHBOARD_SNAPSHOT_BYTES) {
    throw new DashboardSnapshotImportError(
      "too_large",
      `Dashboard snapshot is larger than the ${MAX_DASHBOARD_SNAPSHOT_BYTES} byte limit`,
    );
  }
}

function outcomeIsPublic(status: RoundStatus): boolean {
  return status === "Cleared" || status === "Settled" || status === "Voided";
}

/**
 * Remove every value that was still sealed at the recorded round status.
 *
 * `revealed` is the per-bidder gate: an unrevealed bid keeps its escrow and
 * commitment metadata but loses `bidUsdc` and `valid`. The round winner and
 * winning bid are only public once the round has cleared. Settlement figures
 * are only public after settlement.
 */
export function maskSealedDashboardValues(data: DashboardData): DashboardData {
  const publicOutcome = outcomeIsPublic(data.round.status);
  return {
    ...data,
    round: {
      ...data.round,
      winner: publicOutcome ? data.round.winner : null,
      winningBid: publicOutcome ? data.round.winningBid : null,
    },
    bidders: data.bidders.map((bidder) =>
      bidder.revealed
        ? { ...bidder }
        : { ...bidder, bidUsdc: null, valid: null },
    ),
    settlement:
      data.round.status === "Settled" || data.round.status === "Voided"
        ? data.settlement
        : null,
  };
}

/**
 * Validate one saved dashboard JSON document and mask sealed values.
 *
 * The document must be a single object accepted by `assertDashboardData`.
 */
export function parseDashboardSnapshotJson(text: string): DashboardData {
  assertWithinBounds(new TextEncoder().encode(text).byteLength);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DashboardSnapshotImportError(
      "invalid_json",
      "Dashboard snapshot is not valid JSON",
    );
  }

  try {
    assertDashboardData(parsed);
  } catch (error) {
    if (error instanceof DashboardDataHealthCheckError) {
      throw new DashboardSnapshotImportError(
        "invalid_schema",
        "Dashboard snapshot does not match the dashboard schema",
        error.issues,
      );
    }
    throw new DashboardSnapshotImportError(
      "invalid_schema",
      "Dashboard snapshot does not match the dashboard schema",
    );
  }

  return maskSealedDashboardValues(parsed);
}

/** Read one bounded local file and return its validated, masked snapshot. */
export async function readDashboardSnapshotFile(file: Blob): Promise<DashboardData> {
  assertWithinBounds(file.size);
  return parseDashboardSnapshotJson(await file.text());
}
