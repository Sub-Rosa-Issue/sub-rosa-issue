import { publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardData } from "../dashboard/types";
import type { DashboardSnapshot } from "@sub-rosa/sdk";
import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import { assertDashboardData } from "../dashboard/fixture-health-check";
import { buildDashboardSnapshot } from "../dashboard/snapshot";
import { useTime } from "../lib/time";
import { useDrandCountdown } from "./useDrandCountdown";

const STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const LIVE_POLL_INTERVAL_MS = 30 * 1000; // 30 seconds

export type DashboardRefreshMode = "auto" | "manual" | "low-bandwidth";
export const DASHBOARD_REFRESH_MODES: readonly DashboardRefreshMode[] = [
  "auto",
  "manual",
  "low-bandwidth",
] as const;

export type PageVisibility = "visible" | "hidden";

export interface UseDashboardDataOptions {
  /** Overrides VITE_DASHBOARD_ENDPOINT (used by deterministic tests). */
  endpoint?: string;
  /** Initial refresh mode. Default: automatic polling. */
  refreshMode?: DashboardRefreshMode;
}

export interface UseDashboardDataResult {
  data: DashboardData | null;
  snapshot: DashboardSnapshot | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
  /** Manual update action. Safe to call while another request is pending. */
  refetch: () => void;
  refreshMode: DashboardRefreshMode;
  setRefreshMode: (mode: DashboardRefreshMode) => void;
  /** Timestamp of the last successful refresh, independent of round data. */
  lastSuccessfulRefreshAt: string | null;
  pageVisible: boolean;
}

interface DashboardDataState {
  data: DashboardData | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
  lastSuccessfulRefreshAt: string | null;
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

/** Read the page visibility without assuming a browser global exists. */
export function readPageVisibility(doc?: Document | null): PageVisibility {
  const resolved = doc ?? (typeof document !== "undefined" ? document : null);
  return resolved?.visibilityState === "hidden" ? "hidden" : "visible";
}

/** Subscribe to visibility changes. Returns a no-op cleanup outside a browser. */
export function subscribePageVisibility(
  callback: (visibility: PageVisibility) => void,
  doc?: Document | null,
): () => void {
  const resolved = doc ?? (typeof document !== "undefined" ? document : null);
  if (!resolved?.addEventListener) return () => {};
  const handler = () => callback(readPageVisibility(resolved));
  resolved.addEventListener("visibilitychange", handler);
  return () => resolved.removeEventListener("visibilitychange", handler);
}

function resolveEndpoint(explicit?: string): string | undefined {
  if (explicit !== undefined) return explicit;
  const env = (import.meta as ImportMeta & {
    env?: Record<string, string | undefined>;
  }).env;
  return env?.VITE_DASHBOARD_ENDPOINT;
}

export function useDashboardData(
  options: UseDashboardDataOptions = {},
): UseDashboardDataResult {
  const { clock, scheduler } = useTime();
  const endpoint = resolveEndpoint(options.endpoint);
  const useFixture = !endpoint?.trim();

  const [state, setState] = useState<DashboardDataState>(() => ({
    data: null,
    loading: true,
    error: null,
    stale: false,
    lastSuccessfulRefreshAt: null,
  }));
  const [refreshMode, setRefreshModeState] = useState<DashboardRefreshMode>(
    options.refreshMode ?? "auto",
  );
  const [pageVisible, setPageVisible] = useState<boolean>(
    () => readPageVisibility() === "visible",
  );

  const mounted = useRef(true);
  const requestSeq = useRef(0);
  const activeRequestSeq = useRef<number | null>(null);
  const queued = useRef(false);
  const deferredManual = useRef(false);
  const modeRef = useRef(refreshMode);
  const visibilityRef = useRef(pageVisible);
  const startRefreshRef = useRef<(source?: "auto" | "manual") => void>(() => {});

  const isCurrent = useCallback(
    (seq: number) => mounted.current && seq === requestSeq.current,
    [],
  );

  const fetchData = useCallback(
    async (seq: number) => {
      if (useFixture) {
        if (!isCurrent(seq)) return;
        setState((s) => ({
          ...s,
          data: DASHBOARD_FIXTURE,
          loading: false,
          error: null,
          stale: isStale(DASHBOARD_FIXTURE.meta.fetchedAt, clock.nowMs()),
          lastSuccessfulRefreshAt: clock.toISOString(),
        }));
        return;
      }

      setState((s) => (isCurrent(seq) ? { ...s, loading: true, error: null } : s));

      try {
        const response = await fetch(endpoint!);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const json: unknown = await response.json();
        assertDashboardData(json);
        if (!isCurrent(seq)) return;

        setState((s) => ({
          ...s,
          data: json,
          loading: false,
          error: null,
          stale: isStale(json.meta.fetchedAt, clock.nowMs()),
          lastSuccessfulRefreshAt: clock.toISOString(),
        }));
      } catch (e) {
        if (!isCurrent(seq)) return;
        const message = publicErrorMessage(e);
        setState((s) => ({
          ...s,
          loading: false,
          error: `Failed to fetch dashboard data: ${message}`,
        }));
      }
    },
    [endpoint, useFixture, clock, isCurrent],
  );

  const startRefresh = useCallback(
    (source: "auto" | "manual" = "manual") => {
      if (!mounted.current) return;
      if (!visibilityRef.current) {
        if (source === "manual") deferredManual.current = true;
        return;
      }
      if (activeRequestSeq.current !== null) {
        queued.current = true;
        return;
      }
      const seq = ++requestSeq.current;
      activeRequestSeq.current = seq;
      void fetchData(seq).finally(() => {
        if (activeRequestSeq.current !== seq) return;
        activeRequestSeq.current = null;
        if (queued.current && mounted.current && visibilityRef.current) {
          queued.current = false;
          startRefreshRef.current("manual");
        }
      });
    },
    [fetchData],
  );
  startRefreshRef.current = startRefresh;

  const refetch = useCallback(() => startRefresh("manual"), [startRefresh]);

  const setRefreshMode = useCallback((mode: DashboardRefreshMode) => {
    if (mode === modeRef.current) return;
    modeRef.current = mode;
    // A response started under the previous mode must not update the UI.
    requestSeq.current++;
    activeRequestSeq.current = null;
    queued.current = false;
    deferredManual.current = false;
    setRefreshModeState(mode);
    setState((s) => ({ ...s, loading: false }));
  }, []);

  // Initial load. In low-bandwidth mode this is the only automatic request.
  useEffect(() => {
    mounted.current = true;
    startRefresh("manual");
    return () => {
      mounted.current = false;
      requestSeq.current++;
      activeRequestSeq.current = null;
      queued.current = false;
      deferredManual.current = false;
    };
  }, [startRefresh]);

  // Track visibility and coalesce one refresh when the page returns.
  const wasHidden = useRef(false);
  useEffect(() => {
    visibilityRef.current = pageVisible;
    if (!pageVisible) {
      wasHidden.current = true;
      if (queued.current && modeRef.current !== "auto") deferredManual.current = true;
      queued.current = false;
      return;
    }
    if (!wasHidden.current) return;
    wasHidden.current = false;
    if (deferredManual.current) {
      deferredManual.current = false;
      startRefresh("manual");
    } else if (modeRef.current === "auto") {
      startRefresh("auto");
    }
  }, [pageVisible, startRefresh]);

  useEffect(() => {
    const unsubscribe = subscribePageVisibility((visibility) => {
      setPageVisible(visibility === "visible");
    });
    return unsubscribe;
  }, []);

  // Automatic polling only runs in auto mode while the page is visible.
  useEffect(() => {
    if (useFixture || refreshMode !== "auto" || !pageVisible) return;
    const handle = scheduler.setInterval(
      () => startRefresh("auto"),
      LIVE_POLL_INTERVAL_MS,
    );
    return () => scheduler.clear(handle);
  }, [useFixture, refreshMode, pageVisible, scheduler, startRefresh]);

  // Update stale status periodically
  useEffect(() => {
    if (!state.data) return;

    const checkStale = () => {
      setState((s) => {
        if (!s.data) return s;
        const nowStale = isStale(s.data.meta.fetchedAt, clock.nowMs());
        return nowStale !== s.stale ? { ...s, stale: nowStale } : s;
      });
    };

    const handle = scheduler.setInterval(checkStale, 60_000);
    return () => scheduler.clear(handle);
  }, [state.data, clock, scheduler]);

  // Build the shared snapshot from the drand countdown for the current round's
  // reveal round.  useDrandCountdown returns a stable object that updates when
  // the drand published state changes, so the snapshot is always coherent.
  const revealRound = state.data?.round.revealRound ?? 0;
  const drand = useDrandCountdown(revealRound);

  const snapshot = useMemo<DashboardSnapshot | null>(() => {
    if (!state.data) return null;
    return buildDashboardSnapshot(
      state.data,
      drand.published,
      state.stale,
      drand.error,
    );
  }, [state.data, drand.published, drand.error, state.stale]);

  return {
    ...state,
    snapshot,
    refetch,
    refreshMode,
    setRefreshMode,
    pageVisible,
  };
}
