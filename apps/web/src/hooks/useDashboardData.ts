import { publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchWithTimeout, type TimerHandle } from "@sub-rosa/time";
import type { DashboardData } from "../dashboard/types";
import type { DashboardSnapshot } from "@sub-rosa/sdk";
import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import { assertDashboardData } from "../dashboard/fixture-health-check";
import { buildDashboardSnapshot } from "../dashboard/snapshot";
import { useTime } from "../lib/time";
import { useDrandCountdown } from "./useDrandCountdown";

const STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const LIVE_POLL_INTERVAL_MS = 30 * 1000; // 30 seconds
const RETRY_BASE_DELAY_MS = 5 * 1000; // 5 seconds
const RETRY_MAX_DELAY_MS = 60 * 1000; // 1 minute
const AGE_REFRESH_INTERVAL_MS = 10 * 1000; // 10 seconds

export interface UseDashboardDataResult {
  /** Last snapshot that passed validation. Survives failed refreshes. */
  data: DashboardData | null;
  snapshot: DashboardSnapshot | null;
  /** A request is in flight. */
  loading: boolean;
  /**
   * Message from the most recent failure, held until a refresh succeeds. With
   * `data` present it describes an outage; without it, the initial load failed.
   */
  error: string | null;
  stale: boolean;
  /** Age of `data` in ms, or null when there is no usable timestamp. */
  ageMs: number | null;
  /** Refresh now, superseding any in-flight request or pending retry. */
  refetch: () => void;
}

interface DashboardState {
  data: DashboardData | null;
  loading: boolean;
  error: string | null;
  /** Clock reading that `stale` and `ageMs` are derived from. */
  nowMs: number;
}

/**
 * Determine whether dashboard data fetched at `fetchedAt` should be treated
 * as stale relative to `nowMs`.
 *
 * A missing or unparseable `fetchedAt` is treated as stale rather than
 * fresh: `Date.parse()` returns `NaN` for invalid input, and every
 * comparison against `NaN` (including `>`) evaluates to `false` in
 * JavaScript -- so without an explicit check, malformed timestamp data
 * would silently be reported as fresh instead of triggering the staleness
 * warning it's meant to guard against.
 */
export function isStale(fetchedAt: string | null | undefined, nowMs: number): boolean {
  if (!fetchedAt) {
    return true;
  }

  const fetchedTime = Date.parse(fetchedAt);
  if (!Number.isFinite(fetchedTime)) {
    return true;
  }

  return nowMs - fetchedTime > STALE_THRESHOLD_MS;
}

/** Delay before the next attempt after `failures` consecutive failures (>= 1). */
export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** (failures - 1), RETRY_MAX_DELAY_MS);
}

/** Age of data fetched at `fetchedAt`, or null when the timestamp is unusable. */
export function dataAgeMs(fetchedAt: string, nowMs: number): number | null {
  const fetchedTime = Date.parse(fetchedAt);
  // A server clock slightly ahead of ours must not produce a negative age.
  return Number.isFinite(fetchedTime) ? Math.max(0, nowMs - fetchedTime) : null;
}

/** `endpoint` defaults to VITE_DASHBOARD_ENDPOINT; blank selects fixture mode. */
export function useDashboardData(
  endpoint: string | undefined = import.meta.env?.VITE_DASHBOARD_ENDPOINT,
): UseDashboardDataResult {
  const { clock, scheduler } = useTime();
  const url = endpoint?.trim();

  const [state, setState] = useState<DashboardState>(() => ({
    data: null,
    loading: true,
    error: null,
    nowMs: clock.nowMs(),
  }));

  // Points at the live effect's refresh so manual and scheduled refreshes share
  // one request lifecycle. Null while unmounted.
  const refreshRef = useRef<(() => void) | null>(null);
  const refetch = useCallback(() => refreshRef.current?.(), []);

  useEffect(() => {
    let request: AbortController | undefined;
    let timer: TimerHandle | undefined;
    let failures = 0;

    const stop = () => {
      request?.abort();
      if (timer) scheduler.clear(timer);
      timer = undefined;
    };

    const refresh = async () => {
      stop();

      if (!url) {
        setState({
          data: DASHBOARD_FIXTURE,
          loading: false,
          error: null,
          nowMs: clock.nowMs(),
        });
        return;
      }

      const { signal } = (request = new AbortController());
      setState((s) => ({ ...s, loading: true }));

      // Once aborted, this request has been superseded or unmounted and must
      // neither publish its result nor schedule a follow-up.
      try {
        const response = await fetchWithTimeout(url, { signal }, { scheduler });
        if (!response.ok) {
          // Discard the unread body, which also releases its timeout.
          void response.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        const json: unknown = await response.json();
        if (signal.aborted) return;
        assertDashboardData(json);

        failures = 0;
        setState({ data: json, loading: false, error: null, nowMs: clock.nowMs() });
      } catch (e) {
        if (signal.aborted) return;
        failures += 1;
        const error = `Failed to fetch dashboard data: ${publicErrorMessage(e)}`;
        setState((s) => ({ ...s, loading: false, error, nowMs: clock.nowMs() }));
      }

      timer = scheduler.setTimeout(
        () => void refresh(),
        failures > 0 ? retryDelayMs(failures) : LIVE_POLL_INTERVAL_MS,
      );
    };

    refreshRef.current = () => void refresh();
    void refresh();

    return () => {
      refreshRef.current = null;
      stop();
    };
  }, [url, clock, scheduler]);

  // Keep the displayed age and stale status moving between refreshes.
  useEffect(() => {
    if (!state.data) return;
    const handle = scheduler.setInterval(
      () => setState((s) => ({ ...s, nowMs: clock.nowMs() })),
      AGE_REFRESH_INTERVAL_MS,
    );
    return () => scheduler.clear(handle);
  }, [state.data, clock, scheduler]);

  const { data, loading, error, nowMs } = state;
  const stale = data !== null && isStale(data.meta.fetchedAt, nowMs);
  const ageMs = data && dataAgeMs(data.meta.fetchedAt, nowMs);

  // Build the shared snapshot from the drand countdown for the current round's
  // reveal round.  useDrandCountdown returns a stable object that updates when
  // the drand published state changes, so the snapshot is always coherent.
  const revealRound = data?.round.revealRound ?? 0;
  const drand = useDrandCountdown(revealRound);

  const snapshot = useMemo<DashboardSnapshot | null>(() => {
    if (!data) return null;
    return buildDashboardSnapshot(
      data,
      drand.published,
      stale,
      drand.error,
    );
  }, [data, drand.published, drand.error, stale]);

  return {
    data,
    snapshot,
    loading,
    error,
    stale,
    ageMs,
    refetch,
  };
}
