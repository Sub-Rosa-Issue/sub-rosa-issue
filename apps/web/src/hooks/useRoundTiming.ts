// Copyright (c) 2026 Sub Rosa contributors
// React hook that derives a single, trustworthy clock for the live round
// view (issue #725). It re-reads the deadline when the tab becomes visible
// again, flags large clock jumps, and cleans up all listeners on unmount.
import { useEffect, useRef, useState } from "react";
import { useTime } from "../lib/time";

import {
  buildDeadlineViews,
  createTimingReference,
  observeTime,
  type Deadline,
  type DeadlineView,
  type TimingReference,
} from "../lib/live-timing";

export interface UseRoundTimingOptions {
  deadlines: readonly Deadline[];
  /** Poll the clock this often so a sleeping tab catches up on return. */
  pollMs?: number;
  /** When false the hook keeps the last observation and does not poll. */
  enabled?: boolean;
  /** Document to observe; defaults to the global document. Injected for tests. */
  document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
  /** Wall clock source. Defaults to the time context clock. Injected for tests. */
  now?: () => number;
  /** Scheduler for polling. Defaults to the time context scheduler. */
  scheduler?: { setInterval(cb: () => void, ms: number): unknown; clear(h: unknown): void };
}

interface DocNode {
  readonly visibilityState: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface RoundTimingState {
  reference: TimingReference;
  views: DeadlineView[];
  /** True when the last two readings differed by more than the threshold. */
  clockJump: { deltaMs: number } | null;
  /** True while the tab is hidden; the last known time may be stale. */
  hidden: boolean;
  /** True when the clock jumped and the caller should re-read the deadline. */
  needsRefresh: boolean;
}

function getDocument(
  injected: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null | undefined,
): DocNode | null {
  const node = injected ?? (typeof document === "undefined" ? null : document);
  return (node as DocNode | null) ?? null;
}

function readVisibility(doc: DocNode | null): boolean {
  return doc?.visibilityState === "hidden";
}

export function useRoundTiming({
  deadlines,
  pollMs = 1_000,
  enabled = true,
  document: injectedDocument,
  now,
  scheduler: injectedScheduler,
}: UseRoundTimingOptions): RoundTimingState {
  const { clock, scheduler } = useTime();
  const nowFn = now ?? (() => clock.nowMs());
  const sched = injectedScheduler ?? scheduler;
  const [state, setState] = useState<RoundTimingState>(() => ({
    reference: createTimingReference(0, 0),
    views: [],
    clockJump: null,
    hidden: false,
    needsRefresh: false,
  }));

  const referenceRef = useRef<TimingReference | null>(null);
  const deadlineRef = useRef(deadlines);
  deadlineRef.current = deadlines;
  const pollRef = useRef(pollMs);
  pollRef.current = pollMs;
  const nowRef = useRef(nowFn);
  nowRef.current = nowFn;
  const docRef = useRef(injectedDocument);
  docRef.current = injectedDocument;
  const schedRef = useRef(sched);
  schedRef.current = sched;

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    const doc = getDocument(docRef.current);
    let hidden = readVisibility(doc);
    let handle: { id: number } | undefined;

    function apply(nowMs: number, isHidden: boolean) {
      if (cancelled) return;
      const previous = referenceRef.current;
      const { reference, jump } = observeTime(previous, nowMs);
      referenceRef.current = reference;
      const views = buildDeadlineViews(deadlineRef.current, reference, {
        clockUnreliable: Boolean(jump),
      });
      setState((current) => ({
        reference,
        views,
        clockJump: jump ? { deltaMs: jump.deltaMs } : null,
        hidden: isHidden,
        needsRefresh: Boolean(jump),
      }));
    }

    apply(nowRef.current(), hidden);

    // Re-read the clock and the deadlines when the tab becomes visible again.
    function onVisibilityChange() {
      hidden = readVisibility(doc);
      // Record the new visibility and re-read the clock when the tab becomes
      // visible, so a large clock jump or frozen interval is picked up.
      apply(nowRef.current(), hidden);
    }

    const onVisibility = () => onVisibilityChange();

    handle = schedRef.current.setInterval(() => {
      // While hidden, browsers may freeze timers. Re-read on the next tick so
      // a resumed tab picks up a large clock jump immediately.
      apply(nowRef.current(), readVisibility(doc));
    }, pollRef.current);

    doc?.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      if (handle !== undefined) schedRef.current.clear(handle);
      doc?.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, pollMs, sched]);

  return state;
}