import { publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardData } from "../dashboard/types";
import type { DashboardSnapshot } from "@sub-rosa/sdk";
import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import { assertDashboardData } from "../dashboard/fixture-health-check";
import { buildDashboardSnapshot } from "../dashboard/snapshot";
import { maskSealedDashboardValues } from "../dashboard/snapshot-import";
import { useTime } from "../lib/time";
import { useDrandCountdown } from "./useDrandCountdown";

const STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const LIVE_POLL_INTERVAL_MS = 30 * 1000; // 30 seconds

export type DashboardDataSource = "live" | "recorded";

export interface UseDashboardDataOptions {
  /** Override the live dashboard endpoint, primarily for tests. */
  endpoint?: string;
}

export interface UseDashboardDataResult {
  data: DashboardData | null;
  snapshot: DashboardSnapshot | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
  source: DashboardDataSource;
  /** When inspecting a saved snapshot, the timestamp recorded in its meta. */
  recordedAt: string | null;
  refetch: () => void;
  /** Inspect one validated local snapshot; live polling pauses immediately. */
  importSnapshot: (snapshot: DashboardData) => void;
  /** Return to the previous live data source and resume polling. */
  exitInspection: () => void;
}

interface DashboardState {
  data: DashboardData | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
}

interface RecordedInspection {
  data: DashboardData;
  previousLive: DashboardState;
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

function resolveEndpoint(options?: UseDashboardDataOptions): string | undefined {
  if (options && "endpoint" in options) {
    return options.endpoint;
  }
  return import.meta.env.VITE_DASHBOARD_ENDPOINT as string | undefined;
}

export function useDashboardData(
  options?: UseDashboardDataOptions,
): UseDashboardDataResult {
  const { clock, scheduler } = useTime();
  const endpoint = resolveEndpoint(options);
  const useFixture = !endpoint?.trim();

  const [live, setLive] = useState<DashboardState>(() => ({
    data: null,
    loading: true,
    error: null,
    stale: false,
  }));
  const [inspection, setInspection] = useState<RecordedInspection | null>(null);

  // Every source change bumps the epoch. A response from an older epoch is
  // dropped, so a slow live refresh cannot overwrite a snapshot (or vice
  // versa) after the operator switches views.
  const epoch = useRef(0);
  const sourceRef = useRef<DashboardDataSource>("live");
  const liveRef = useRef(live);
  liveRef.current = live;
  const inspectionRef = useRef(inspection);
  inspectionRef.current = inspection;

  const fetchData = useCallback(async () => {
    if (sourceRef.current !== "live") return;
    const requestEpoch = epoch.current;

    if (useFixture) {
      if (requestEpoch !== epoch.current || sourceRef.current !== "live") return;
      setLive((s) => ({
        ...s,
        data: DASHBOARD_FIXTURE,
        loading: false,
        error: null,
        stale: isStale(DASHBOARD_FIXTURE.meta.fetchedAt, clock.nowMs()),
      }));
      return;
    }

    setLive((s) => ({ ...s, loading: true, error: null }));

    try {
      const response = await fetch(endpoint!);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const json: unknown = await response.json();
      assertDashboardData(json);

      if (requestEpoch !== epoch.current || sourceRef.current !== "live") return;

      setLive((s) => ({
        ...s,
        data: json,
        loading: false,
        error: null,
        stale: isStale(json.meta.fetchedAt, clock.nowMs()),
      }));
    } catch (e) {
      if (requestEpoch !== epoch.current || sourceRef.current !== "live") return;
      const message = publicErrorMessage(e);
      setLive((s) => ({
        ...s,
        loading: false,
        error: `Failed to fetch dashboard data: ${message}`,
      }));
    }
  }, [endpoint, useFixture, clock]);

  const source: DashboardDataSource = inspection ? "recorded" : "live";

  useEffect(() => {
    if (source !== "live") return;

    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      await fetchData();
    };

    void tick();

    let intervalHandle: ReturnType<typeof scheduler.setInterval> | undefined;
    if (!useFixture) {
      intervalHandle = scheduler.setInterval(() => void tick(), LIVE_POLL_INTERVAL_MS);
    }

    return () => {
      cancelled = true;
      if (intervalHandle !== undefined) {
        scheduler.clear(intervalHandle);
      }
    };
  }, [fetchData, useFixture, scheduler, source]);

  const importSnapshot = useCallback((snapshot: DashboardData) => {
    epoch.current += 1;
    sourceRef.current = "recorded";
    setInspection({
      data: maskSealedDashboardValues(snapshot),
      previousLive: liveRef.current,
    });
  }, []);

  const exitInspection = useCallback(() => {
    epoch.current += 1;
    sourceRef.current = "live";
    const previous = inspectionRef.current;
    if (previous) {
      setLive(previous.previousLive);
    }
    setInspection(null);
  }, []);

  const active: DashboardState = inspection
    ? {
        data: inspection.data,
        loading: false,
        error: null,
        stale: isStale(inspection.data.meta.fetchedAt, clock.nowMs()),
      }
    : live;

  // Update stale status periodically for the live source only. A recorded
  // snapshot keeps its recorded timestamp and is labelled as recorded instead.
  useEffect(() => {
    if (!live.data || inspection) return;

    const checkStale = () => {
      setLive((s) => {
        if (!s.data) return s;
        const nowStale = isStale(s.data.meta.fetchedAt, clock.nowMs());
        return nowStale !== s.stale ? { ...s, stale: nowStale } : s;
      });
    };

    const handle = scheduler.setInterval(checkStale, 60_000);
    return () => scheduler.clear(handle);
  }, [live.data, inspection, clock, scheduler]);

  // Build the shared snapshot from the drand countdown for the current round's
  // reveal round.  useDrandCountdown returns a stable object that updates when
  // the drand published state changes, so the snapshot is always coherent.
  // A recorded snapshot is projected from its recorded round status alone; the
  // live drand clock must not turn sealed data into revealed data.
  const revealRound = active.data?.round.revealRound ?? 0;
  const drand = useDrandCountdown(revealRound);
  const drandPublished = source === "live" && drand.published;

  const snapshot = useMemo<DashboardSnapshot | null>(() => {
    if (!active.data) return null;
    return buildDashboardSnapshot(
      active.data,
      drandPublished,
      active.stale,
      source === "live" ? drand.error : null,
    );
  }, [active.data, active.stale, drandPublished, drand.error, source]);

  return {
    data: active.data,
    loading: active.loading,
    error: active.error,
    stale: active.stale,
    source,
    recordedAt: inspection ? inspection.data.meta.fetchedAt : null,
    snapshot,
    refetch: () => {
      if (sourceRef.current === "live") void fetchData();
    },
    importSnapshot,
    exitInspection,
  };
}
