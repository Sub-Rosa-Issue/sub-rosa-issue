// Copyright (c) 2026 Sub Rosa contributors
// Pure timing model for the live round view (issue #725).
//
// The view shows a round deadline that comes from drand, but the browser clock
// can jump backwards (slept laptop, time sync) or forwards. This module keeps
// one reference time and reports every deadline in one vocabulary: upcoming,
// elapsed and stale, plus an explicit clock jump marker. It never infers that
// the blockchain phase changed: phase and action eligibility stay authoritative
// in the round status.

/** How many milliseconds the local clock may move before we call it a jump. */
export const CLOCK_SKEW_THRESHOLD_MS = 5_000;

/** A deadline the client knows about. `timeMs` is the absolute target. */
export interface Deadline {
  /** Stable key, e.g. "commit" or "reveal". */
  id: string;
  /** Absolute epoch milliseconds of the deadline. */
  timeMs: number;
}

/** What a deadline means relative to the reference time. */
export type DeadlinePhase = "upcoming" | "elapsed" | "stale";

/** A clock jump between two readings of the same wall clock. */
export interface ClockJump {
  /** Milliseconds the clock moved; negative means it went backwards. */
  deltaMs: number;
  /** True when the jump is large enough to distrust the reading. */
  significant: boolean;
}

/** The single reference time used for every deadline in one render. */
export interface TimingReference {
  /** Milliseconds the client believes now is. */
  nowMs: number;
  /** Monotonic counter bumped on every accepted observation. */
  tick: number;
}

/** A round deadline evaluated against a reference time. */
export interface DeadlineView {
  deadline: Deadline;
  phase: DeadlinePhase;
  /** Milliseconds from now to the deadline. Negative when elapsed. */
  deltaMs: number;
  /** Whole seconds remaining; 0 when elapsed. */
  secondsRemaining: number;
  /** True when the reference time is not trustworthy for this deadline. */
  clockUnreliable: boolean;
}

export function isClockJump(laterMs: number, earlierMs: number): ClockJump {
  const deltaMs = laterMs - earlierMs;
  return { deltaMs, significant: Math.abs(deltaMs) > CLOCK_SKEW_THRESHOLD_MS };
}

export function createTimingReference(nowMs: number, tick = 0): TimingReference {
  return { nowMs, tick };
}

/**
 * Advance the reference time. When the wall clock moves by more than the
 * threshold we flag the jump so the UI can warn and re-read the deadline from
 * the source instead of sliding every deadline at once.
 */
export function observeTime(
  previous: TimingReference | null,
  nowMs: number,
): { reference: TimingReference; jump: ClockJump | null } {
  if (previous === null) {
    return { reference: createTimingReference(nowMs, 1), jump: null };
  }
  const jump = isClockJump(nowMs, previous.nowMs);
  return {
    reference: createTimingReference(nowMs, previous.tick + 1),
    jump: jump.significant ? jump : null,
  };
}

export function classifyDeadline(deadline: Deadline, nowMs: number): DeadlineView {
  const deltaMs = deadline.timeMs - nowMs;
  const phase: DeadlinePhase = deltaMs > 0 ? "upcoming" : "elapsed";
  return {
    deadline,
    phase,
    deltaMs,
    secondsRemaining: deltaMs > 0 ? Math.floor(deltaMs / 1000) : 0,
    clockUnreliable: false,
  };
}

export function withClockReliability(view: DeadlineView, unreliable: boolean): DeadlineView {
  return { ...view, clockUnreliable: unreliable };
}

export function orderDeadlines(views: DeadlineView[]): DeadlineView[] {
  return [...views].sort((a, b) => a.deadline.timeMs - b.deadline.timeMs);
}

/** A round is stale once it has been past its last known deadline for longer than this. */
export const STALE_AFTER_MS = 60_000;

export function markStale(view: DeadlineView, nowMs: number): DeadlineView {
  if (view.phase !== "elapsed") return view;
  if (nowMs - view.deadline.timeMs < STALE_AFTER_MS) return view;
  return { ...view, phase: "stale" };
}

/** Evaluate every deadline against one reference time, in deadline order. */
export function buildDeadlineViews(
  deadlines: readonly Deadline[],
  reference: TimingReference,
  opts: { clockUnreliable?: boolean; nowMs?: number } = {},
): DeadlineView[] {
  const now = opts.nowMs ?? reference.nowMs;
  const views = deadlines.map((deadline) => classifyDeadline(deadline, now));
  const marked = views.map((view) => withClockReliability(view, Boolean(opts.clockUnreliable)));
  return markStaleAll(marked, now);
}

function markStaleAll(views: DeadlineView[], nowMs: number): DeadlineView[] {
  return orderDeadlines(views.map((view) => markStale(view, nowMs)));
}