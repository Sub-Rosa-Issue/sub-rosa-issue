// Copyright (c) 2026 Sub Rosa contributors
//
// Local-only comparison of two saved public demo traces.
//
// Both fixtures are validated with the same schema the Evidence view uses,
// then aligned by lifecycle phase and occurrence. Nothing here reads from or
// writes to the network: the browser handles the two local files and computes
// the report in memory.

import type { DemoTrace } from "./trace";
import {
  assertDemoTrace,
  DemoTraceHealthCheckError,
} from "./trace-health-check";

/** A single saved trace fixture may be at most 512 KiB. */
export const MAX_DEMO_TRACE_FIXTURE_BYTES = 512 * 1024;

export type DemoTraceFixtureErrorCode =
  | "too_large"
  | "invalid_json"
  | "invalid_schema";

export class DemoTraceFixtureError extends Error {
  readonly name = "DemoTraceFixtureError";

  constructor(
    readonly code: DemoTraceFixtureErrorCode,
    message: string,
    readonly issues: string[] = [],
  ) {
    super(message);
  }
}

function assertWithinBounds(byteLength: number): void {
  if (byteLength > MAX_DEMO_TRACE_FIXTURE_BYTES) {
    throw new DemoTraceFixtureError(
      "too_large",
      `Demo trace fixture is larger than the ${MAX_DEMO_TRACE_FIXTURE_BYTES} byte limit`,
    );
  }
}

/** Validate one saved public trace JSON document. */
export function parseDemoTraceFixtureJson(text: string): DemoTrace {
  assertWithinBounds(new TextEncoder().encode(text).byteLength);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DemoTraceFixtureError(
      "invalid_json",
      "Demo trace fixture is not valid JSON",
    );
  }

  try {
    assertDemoTrace(parsed);
  } catch (error) {
    if (error instanceof DemoTraceHealthCheckError) {
      throw new DemoTraceFixtureError(
        "invalid_schema",
        "Demo trace fixture does not match the public trace schema",
        error.issues,
      );
    }
    throw new DemoTraceFixtureError(
      "invalid_schema",
      "Demo trace fixture does not match the public trace schema",
    );
  }

  return parsed;
}

/** Read one bounded local file and return its validated trace. */
export async function readDemoTraceFixtureFile(file: Blob): Promise<DemoTrace> {
  assertWithinBounds(file.size);
  return parseDemoTraceFixtureJson(await file.text());
}

export type TraceDifferenceGroup = "timing" | "missing" | "outcome";

export type TraceDifferenceCode =
  | "recorded_at"
  | "drand_round"
  | "lifecycle_order"
  | "event_missing_on_left"
  | "event_missing_on_right"
  | "bidder_missing_on_left"
  | "bidder_missing_on_right"
  | "round_status"
  | "clear_winner"
  | "contract_balance"
  | "settlement_operator"
  | "settlement_refunds"
  | "settlement_note"
  | "lifecycle_event"
  | "winner"
  | "bidder_bid";

export interface TraceDifference {
  group: TraceDifferenceGroup;
  code: TraceDifferenceCode;
  /** Stable path to the compared field. */
  path: string;
  message: string;
  left: unknown;
  right: unknown;
}

export interface AlignedLifecycleEvent {
  /** Lifecycle phase, e.g. `commit`. */
  phase: string;
  /** Zero-based occurrence among events with the same phase. */
  occurrence: number;
  /** Position in the left trace, or null when only the right trace has it. */
  leftIndex: number | null;
  /** Position in the right trace, or null when only the left trace has it. */
  rightIndex: number | null;
  left: DemoTrace["lifecycle"][number] | null;
  right: DemoTrace["lifecycle"][number] | null;
}

export interface TraceComparisonSummary {
  timing: number;
  missing: number;
  outcome: number;
}

export interface TraceComparison {
  equal: boolean;
  differences: TraceDifference[];
  groups: Record<TraceDifferenceGroup, TraceDifference[]>;
  summary: TraceComparisonSummary;
  alignedLifecycle: AlignedLifecycleEvent[];
}

interface IndexedEvent {
  phase: string;
  occurrence: number;
  index: number;
  event: DemoTrace["lifecycle"][number];
}

function indexLifecycle(trace: DemoTrace): IndexedEvent[] {
  const occurrences = new Map<string, number>();
  return trace.lifecycle.map((event, index) => {
    const occurrence = occurrences.get(event.phase) ?? 0;
    occurrences.set(event.phase, occurrence + 1);
    return { phase: event.phase, occurrence, index, event };
  });
}

function eventKey(phase: string, occurrence: number): string {
  return `${phase}#${occurrence}`;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    );
  }
  return false;
}

function winnerLabels(trace: DemoTrace): string[] {
  return trace.bidders
    .filter((bidder) => bidder.winner)
    .map((bidder) => bidder.label)
    .sort();
}

function bidderMap(trace: DemoTrace): Map<string, DemoTrace["bidders"][number]> {
  return new Map(trace.bidders.map((bidder) => [bidder.label, bidder]));
}

/**
 * Compare two validated traces. Repeated lifecycle phases are aligned by
 * occurrence, so the second `commit` on the left is compared with the second
 * `commit` on the right rather than with the first one.
 */
export function compareDemoTraces(left: DemoTrace, right: DemoTrace): TraceComparison {
  const differences: TraceDifference[] = [];

  const add = (
    group: TraceDifferenceGroup,
    code: TraceDifferenceCode,
    path: string,
    message: string,
    leftValue: unknown,
    rightValue: unknown,
  ) => {
    differences.push({
      group,
      code,
      path,
      message,
      left: leftValue,
      right: rightValue,
    });
  };

  if (left.meta.recordedAt !== right.meta.recordedAt) {
    add(
      "timing",
      "recorded_at",
      "meta.recordedAt",
      `recorded at differs: ${left.meta.recordedAt} vs ${right.meta.recordedAt}`,
      left.meta.recordedAt,
      right.meta.recordedAt,
    );
  }

  if (left.keeper.drandRound !== right.keeper.drandRound) {
    add(
      "timing",
      "drand_round",
      "keeper.drandRound",
      `drand round differs: ${left.keeper.drandRound} vs ${right.keeper.drandRound}`,
      left.keeper.drandRound,
      right.keeper.drandRound,
    );
  }

  const leftEvents = indexLifecycle(left);
  const rightEvents = indexLifecycle(right);
  const rightByKey = new Map(
    rightEvents.map((event) => [eventKey(event.phase, event.occurrence), event]),
  );
  const leftByKey = new Map(
    leftEvents.map((event) => [eventKey(event.phase, event.occurrence), event]),
  );

  const alignedLifecycle: AlignedLifecycleEvent[] = [];

  const align = (key: string, leftEvent: IndexedEvent | undefined, rightEvent: IndexedEvent | undefined) => {
    const phase = (leftEvent ?? rightEvent)!.phase;
    const occurrence = (leftEvent ?? rightEvent)!.occurrence;
    alignedLifecycle.push({
      phase,
      occurrence,
      leftIndex: leftEvent?.index ?? null,
      rightIndex: rightEvent?.index ?? null,
      left: leftEvent?.event ?? null,
      right: rightEvent?.event ?? null,
    });

    if (leftEvent && !rightEvent) {
      add(
        "missing",
        "event_missing_on_right",
        `lifecycle.${eventKey(phase, occurrence)}`,
        `lifecycle event ${eventKey(phase, occurrence)} is missing from the right trace`,
        leftEvent.event,
        null,
      );
      return;
    }
    if (!leftEvent && rightEvent) {
      add(
        "missing",
        "event_missing_on_left",
        `lifecycle.${eventKey(phase, occurrence)}`,
        `lifecycle event ${eventKey(phase, occurrence)} is missing from the left trace`,
        null,
        rightEvent.event,
      );
      return;
    }

    const a = leftEvent!.event;
    const b = rightEvent!.event;
    if (leftEvent!.index !== rightEvent!.index) {
      add(
        "timing",
        "lifecycle_order",
        `lifecycle.${eventKey(phase, occurrence)}.index`,
        `lifecycle event ${eventKey(phase, occurrence)} is at position ${leftEvent!.index} on the left and ${rightEvent!.index} on the right`,
        leftEvent!.index,
        rightEvent!.index,
      );
    }

    for (const field of ["label", "detail", "status"] as const) {
      if (a[field] !== b[field]) {
        add(
          "outcome",
          "lifecycle_event",
          `lifecycle.${eventKey(phase, occurrence)}.${field}`,
          `lifecycle event ${eventKey(phase, occurrence)} ${field} differs`,
          a[field],
          b[field],
        );
      }
    }
  };

  for (const event of leftEvents) {
    align(eventKey(event.phase, event.occurrence), event, rightByKey.get(eventKey(event.phase, event.occurrence)));
  }
  for (const event of rightEvents) {
    if (!leftByKey.has(eventKey(event.phase, event.occurrence))) {
      align(eventKey(event.phase, event.occurrence), undefined, event);
    }
  }

  if (left.meta.roundStatus !== right.meta.roundStatus) {
    add(
      "outcome",
      "round_status",
      "meta.roundStatus",
      `round status differs: ${left.meta.roundStatus} vs ${right.meta.roundStatus}`,
      left.meta.roundStatus,
      right.meta.roundStatus,
    );
  }

  if (left.keeper.clearWinner !== right.keeper.clearWinner) {
    add(
      "outcome",
      "clear_winner",
      "keeper.clearWinner",
      `clear winner differs: ${left.keeper.clearWinner ?? "none"} vs ${right.keeper.clearWinner ?? "none"}`,
      left.keeper.clearWinner ?? null,
      right.keeper.clearWinner ?? null,
    );
  }

  if (left.keeper.contractBalanceFinal !== right.keeper.contractBalanceFinal) {
    add(
      "outcome",
      "contract_balance",
      "keeper.contractBalanceFinal",
      `final contract balance differs: ${left.keeper.contractBalanceFinal} vs ${right.keeper.contractBalanceFinal}`,
      left.keeper.contractBalanceFinal,
      right.keeper.contractBalanceFinal,
    );
  }

  for (const field of ["operatorReceivedUsdc", "refundsUsdc", "note"] as const) {
    if (left.settlement[field] !== right.settlement[field]) {
      add(
        "outcome",
        field === "note" ? "settlement_note" : field === "operatorReceivedUsdc" ? "settlement_operator" : "settlement_refunds",
        `settlement.${field}`,
        `settlement ${field} differs`,
        left.settlement[field],
        right.settlement[field],
      );
    }
  }

  const leftWinners = winnerLabels(left);
  const rightWinners = winnerLabels(right);
  if (!sameValue(leftWinners, rightWinners)) {
    add(
      "outcome",
      "winner",
      "bidders.winner",
      `winning bidder differs: [${leftWinners.join(", ")}] vs [${rightWinners.join(", ")}]`,
      leftWinners,
      rightWinners,
    );
  }

  const leftBidders = bidderMap(left);
  const rightBidders = bidderMap(right);
  for (const [label, bidder] of leftBidders) {
    const other = rightBidders.get(label);
    if (!other) {
      add(
        "missing",
        "bidder_missing_on_right",
        `bidders.${label}`,
        `bidder "${label}" is missing from the right trace`,
        bidder.label,
        null,
      );
      continue;
    }
    if (bidder.bidUsdc !== other.bidUsdc) {
      add(
        "outcome",
        "bidder_bid",
        `bidders.${label}.bidUsdc`,
        `bid for "${label}" differs: ${bidder.bidUsdc ?? "none"} vs ${other.bidUsdc ?? "none"}`,
        bidder.bidUsdc,
        other.bidUsdc,
      );
    }
  }
  for (const label of rightBidders.keys()) {
    if (!leftBidders.has(label)) {
      add(
        "missing",
        "bidder_missing_on_left",
        `bidders.${label}`,
        `bidder "${label}" is missing from the left trace`,
        null,
        label,
      );
    }
  }

  const groups: Record<TraceDifferenceGroup, TraceDifference[]> = {
    timing: differences.filter((difference) => difference.group === "timing"),
    missing: differences.filter((difference) => difference.group === "missing"),
    outcome: differences.filter((difference) => difference.group === "outcome"),
  };

  return {
    equal: differences.length === 0,
    differences,
    groups,
    summary: {
      timing: groups.timing.length,
      missing: groups.missing.length,
      outcome: groups.outcome.length,
    },
    alignedLifecycle,
  };
}
