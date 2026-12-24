import { publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DashboardData } from "../dashboard/types";
import type { DashboardSnapshot } from "@sub-rosa/sdk";
import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import { assertDashboardData } from "../dashboard/fixture-health-check";
import { buildDashboardSnapshot } from "../dashboard/snapshot";
import {
  DASHBOARD_STALE_THRESHOLD_MS,
  FRESHNESS_AGE_TICK_MS,
  projectDashboardFreshness,
  type DashboardFreshness,
} from "../dashboard/freshness";
import { useTime } from "../lib/time";
import { useDrandCountdown } from "./useDrandCountdown";

const STALE_THRESHOLD_MS = DASHBOARD_STALE_THRESHOLD_MS;
const LIVE_POLL_INTERVAL_MS = 30 * 1000; // 30 seconds

export interface UseDashboardDataResult {
  data: DashboardData | null;
  snapshot: DashboardSnapshot | null;
  freshness: DashboardFreshness | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
  refetch: () => void;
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

export interface UseDashboardDataOptions {
  /** Explicit endpoint override. Defaults to VITE_DASHBOARD_ENDPOINT. */
  endpoint?: string | null;
}

export function useDashboardData(
  options: UseDashboardDataOptions = {},
): UseDashboardDataResult {
  const { clock, scheduler } = useTime();
  const configuredEndpoint = import.meta.env?.VITE_DASHBOARD_ENDPOINT as
    | string
    | undefined;
  const endpoint =
    options.endpoint === undefined
      ? configuredEndpoint
      : (options.endpoint ?? undefined);
  const useFixture = !endpoint?.trim();
  const source = useFixture ? "fixture" : "live";

  const [state, setState] = useState<
    Omit<UseDashboardDataResult, "snapshot" | "freshness" | "refetch">
  >(() => ({
    data: null,
    loading: true,
    error: null,
    stale: false,
  }));
  const [ageNowMs, setAgeNowMs] = useState(() => clock.nowMs());

  const fetchData = useCallback(async () => {
    if (useFixture) {
      setState((s) => ({
        ...s,
        data: DASHBOARD_FIXTURE,
        loading: false,
        error: null,
        stale: isStale(DASHBOARD_FIXTURE.meta.fetchedAt, clock.nowMs()),
      }));
      return;
    }

    setState((s) => ({ ...s, loading: true, error: null }));

    try {
      const response = await fetch(endpoint!);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const json: unknown = await response.json();
      assertDashboardData(json);

      // A new contract or round starts a new observation window.  Replacing
      // the data re-keys the freshness projection below, so old section
      // observations are cleared instead of carried into the new round.
      setState((s) => ({
        ...s,
        data: json,
        loading: false,
        error: null,
        stale: isStale(json.meta.fetchedAt, clock.nowMs()),
      }));
    } catch (e) {
      const message = publicErrorMessage(e);
      setState((s) => ({
        ...s,
        loading: false,
        error: `Failed to fetch dashboard data: ${message}`,
      }));
    }
  }, [endpoint, useFixture, clock]);

  useEffect(() => {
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
  }, [fetchData, useFixture, scheduler]);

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

  // Local age ticker: advances the freshness projection without any network
  // request.  Keyed on the contract + round identity so switching rounds or
  // contracts clears the old observations and starts a fresh timer.
  const dataIdentity = state.data
    ? `${state.data.meta.contractId}:${state.data.meta.roundId}`
    : null;

  useEffect(() => {
    if (!state.data) {
      setAgeNowMs(clock.nowMs());
      return;
    }

    setAgeNowMs(clock.nowMs());
    const handle = scheduler.setInterval(
      () => setAgeNowMs(clock.nowMs()),
      FRESHNESS_AGE_TICK_MS,
    );
    return () => scheduler.clear(handle);
  }, [dataIdentity, state.data, clock, scheduler]);

  const freshness = useMemo<DashboardFreshness | null>(() => {
    if (!state.data) return null;
    return projectDashboardFreshness(state.data, {
      nowMs: ageNowMs,
      source,
    });
  }, [state.data, ageNowMs, source]);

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
    freshness,
    refetch: fetchData,
  };
}
