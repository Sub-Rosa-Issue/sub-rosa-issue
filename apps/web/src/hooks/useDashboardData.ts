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

export interface UseDashboardDataResult {
  data: DashboardData | null;
  snapshot: DashboardSnapshot | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
  refetch: () => void;
  unavailable: boolean;
  malformed: boolean;
}

export interface DashboardSelection {
  roundId?: number;
  network?: string;
  contractId?: string;
}

export interface DashboardSelectionValidation {
  valid: boolean;
  malformed: boolean;
  unavailable: boolean;
  selection: DashboardSelection;
  message: string | null;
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

export function useDashboardData(selection?: DashboardSelection): UseDashboardDataResult {
  const { clock, scheduler } = useTime();
  const endpoint = import.meta.env.VITE_DASHBOARD_ENDPOINT as string | undefined;
  const useFixture = !endpoint?.trim();
  const activeRequest = useRef<AbortController | null>(null);

  const [state, setState] = useState<Omit<UseDashboardDataResult, "snapshot" | "refetch">>(() => ({
    data: null,
    loading: true,
    error: null,
    stale: false,
    unavailable: false,
    malformed: false,
  }));

  const fetchData = useCallback(async () => {
    if (useFixture) {
      setState((s) => ({
        ...s,
        data: DASHBOARD_FIXTURE,
        loading: false,
        error: null,
        stale: isStale(DASHBOARD_FIXTURE.meta.fetchedAt, clock.nowMs()),
        unavailable: Boolean(selection?.roundId && selection.roundId !== DASHBOARD_FIXTURE.meta.roundId),
        malformed: false,
      }));
      return;
    }

    setState((s) => ({ ...s, loading: true, error: null, unavailable: false, malformed: false }));

    try {
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      const url = new URL(endpoint!);
      if (selection?.roundId) url.searchParams.set("round", String(selection.roundId));
      if (selection?.network) url.searchParams.set("network", selection.network);
      if (selection?.contractId) url.searchParams.set("contract", selection.contractId);
      const response = await fetch(url.toString(), { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const json: unknown = await response.json();
      assertDashboardData(json);

      setState((s) => ({
        ...s,
        data: json,
        loading: false,
        error: null,
        stale: isStale(json.meta.fetchedAt, clock.nowMs()),
        unavailable: Boolean(selection?.roundId && json.meta.roundId !== selection.roundId),
        malformed: false,
      }));
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      const message = publicErrorMessage(e);
      setState((s) => ({
        ...s,
        loading: false,
        error: `Failed to fetch dashboard data: ${message}`,
        unavailable: false,
        malformed: false,
      }));
    }
  }, [endpoint, useFixture, clock, selection?.roundId, selection?.network, selection?.contractId]);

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
    refetch: fetchData,
  };
}
