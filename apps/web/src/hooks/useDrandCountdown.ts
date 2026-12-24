// Copyright (c) 2026 Sub Rosa contributors
import { useEffect, useRef, useState } from "react";
import { useTime } from "../lib/time";

import { localCountdown, type DrandCountdown } from "../lib/countdown";
import { observeTime,
  type ClockJump,
  type TimingReference,
} from "../lib/live-timing";

export { formatCountdown, type DrandCountdown } from "../lib/countdown";

export interface UseDrandCountdownOptions {
  /** Wall clock source. Defaults to the time context. Injected for tests. */
  now?: () => number;
  /** Document to observe. Defaults to the global document. Injected for tests. */
  document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
}

/**
 * Count down to a drand round and refresh on a schedule.
 *
 * Re-reads the clock when the tab becomes visible again and flags a clock jump
 * larger than the threshold, so the UI can warn instead of showing a countdown
 * that slid because the wall clock moved. The returned object keeps the same
 * fields as before, plus `clockJump` and `hidden`.
 */
export function useDrandCountdown(
  targetRound: number,
  pollMs = 1_000,
  options: UseDrandCountdownOptions = {},
): DrandCountdown & { clockJump: ClockJump | null; hidden: boolean } {
  const { clock, scheduler } = useTime();
  const nowRef = useRef(options.now ?? (() => clock.nowMs()));
  nowRef.current = options.now ?? (() => clock.nowMs());
  const docRef = useRef<typeof doc>(options.document ?? (typeof document === "undefined" ? null : document));
  docRef.current = options.document ?? (typeof document === "undefined" ? null : document);

  const initialNow = options.now ?? (() => clock.nowMs());
  const [state, setState] = useState<DrandCountdown>(() => ({
    loading: false,
    error: null,
    ...localCountdown(targetRound, initialNow()),
  }));
  const [clockJump, setClockJump] = useState<ClockJump | null>(null);
  const [hidden, setHidden] = useState(false);
  const referenceRef = { current: null as TimingReference | null };

  useEffect(() => {
    let cancelled = false;
    let handle: ReturnType<typeof setInterval> | undefined;

    function read() {
      if (cancelled) return;
      const nowMs = nowRef.current();
      const previous = referenceRef.current;
      const observation = observeTime(previous, nowMs);
      referenceRef.current = observation.reference;
      setClockJump(observation.jump);
      const countdown = localCountdown(targetRound, nowMs);
      setState({ loading: false, error: null, ...countdown });
    }

    const doc = docRef.current;
    function onVisibilityChange() {
      if (!doc) return;
      setHidden(doc.visibilityState === "hidden");
      read();
    }

    read();
    handle = scheduler.setInterval(read, pollMs);
    doc?.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      if (handle !== undefined) scheduler.clear(handle);
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [targetRound, pollMs, scheduler]);

  return { ...state, clockJump, hidden };
}