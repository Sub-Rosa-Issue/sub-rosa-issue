import { publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardData } from "../dashboard/types";
import type { DashboardSnapshot } from "@sub-rosa/sdk";
import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import { assertDashboardData } from "../dashboard/fixture-health-check";
import { buildDashboardSnapshot, type DashboardDataSource } from "../dashboard/snapshot";
import {
  DASHBOARD_STALE_THRESHOLD_MS,
  FRESHNESS_AGE_TICK_MS,
  projectDashboardFreshness,
  type DashboardFreshness,
} from "../dashboard/freshness";
import {
  sameDashboardScope, createDashboardRefreshLease, dashboardRefreshNetworkKey, isNewerDashboardData, mayClaimDashboardRefreshLease,
  ownsDashboardRefreshLease, requiresIndependentDashboardPolling,
} from "../dashboard/refresh-lease";
import { useTime } from "../lib/time";
import { useDrandCountdown } from "./useDrandCountdown";

const STALE_THRESHOLD_MS = DASHBOARD_STALE_THRESHOLD_MS;
const LIVE_POLL_INTERVAL_MS = 30 * 1000; // 30 seconds
const LEASE_MS = 15 * 1000;
const LEASE_RETRY_MS = 2 * 1000;
const LEASE_VERIFY_MS = 40;

export interface UseDashboardDataResult {
  data: DashboardData | null;
  snapshot: DashboardSnapshot | null;
  freshness: DashboardFreshness | null;
  source: DashboardDataSource;
  loading: boolean;
  /**
   * Message from the most recent failure, held until a refresh succeeds. With
   * `data` present it describes an outage; without it, the initial load failed.
   */
  error: string | null;
  stale: boolean;
  /** Age of `data` in ms, or null when there is no usable timestamp. */
  ageMs: number | null;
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
  const configuredEndpoint = import.meta.env?.VITE_DASHBOARD_ENDPOINT as
    | string
    | undefined;
  const endpoint =
    options.endpoint === undefined
      ? configuredEndpoint
      : (options.endpoint ?? undefined);
  const useFixture = !endpoint?.trim();
  const activeRequest = useRef<AbortController | null>(null);

  const [state, setState] = useState<
    Omit<UseDashboardDataResult, "snapshot" | "freshness" | "source" | "ageMs" | "refetch">
  >(() => ({
    data: null,
    loading: true,
    error: null,
    stale: false,
    unavailable: false,
    malformed: false,
  }));
  const [ageNowMs, setAgeNowMs] = useState(() => clock.nowMs());
  const latestData = useRef<DashboardData | null>(null);
  const latestRequest = useRef(0);
  const meta = state.data?.meta;
  const scopeKey = meta ? JSON.stringify([meta.network, meta.contractId, meta.roundId]) : null;

  const fetchData = useCallback(async () => {
    const request = ++latestRequest.current;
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
      if (request !== latestRequest.current) return;
      assertDashboardData(json);
      if (!isNewerDashboardData(json, latestData.current)) {
        setState((s) => ({ ...s, loading: false, error: null }));
        return;
      }
      latestData.current = json;

      // A new contract or round starts a new observation window.  Replacing
      // the data re-keys the freshness projection below, so old section
      // observations are cleared instead of carried into the new round.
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
    // Establish the scope from a direct response, never from a peer.
    latestData.current = null;
    setState({ data: null, loading: true, error: null, stale: false });
    void fetchData();
    return () => { latestRequest.current += 1; };
  }, [fetchData]);

  useEffect(() => {
    if (useFixture) return;
    if (!scopeKey) {
      const retry = scheduler.setInterval(() => { void fetchData(); }, LIVE_POLL_INTERVAL_MS);
      return () => scheduler.clear(retry);
    }
    let cancelled = false;
    const networkKey = dashboardRefreshNetworkKey(JSON.stringify([endpoint!.trim(), scopeKey]));
    const leaseKey = `sub-rosa:dashboard-refresh:${networkKey}`;
    const messageKey = `${leaseKey}:message`;
    const owner = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    const canUseStorage = (() => {
      try {
        const probe = `${leaseKey}:probe:${owner}`;
        localStorage.setItem(probe, "1");
        localStorage.removeItem(probe);
        return true;
      } catch { return false; }
    })();
    let channel: BroadcastChannel | undefined;
    try { channel = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(leaseKey); }
    catch { channel = undefined; }
    let isLeader = false;
    let verifyHandle: ReturnType<typeof scheduler.setTimeout> | undefined;
    let electionHandle: ReturnType<typeof scheduler.setInterval> | undefined;
    let pollHandle: ReturnType<typeof scheduler.setInterval> | undefined;
    let renewalHandle: ReturnType<typeof scheduler.setInterval> | undefined;

    const readLease = (): { owner: string; expiresAt: number; roundId: number | null } | null => {
      if (!canUseStorage) return null;
      try {
        const value: unknown = JSON.parse(localStorage.getItem(leaseKey) ?? "null");
        if (!value || typeof value !== "object") return null;
        const lease = value as Record<string, unknown>;
        return typeof lease.owner === "string" && typeof lease.expiresAt === "number"
          && Number.isFinite(lease.expiresAt) && lease.expiresAt <= clock.nowMs() + LEASE_MS
          && (lease.roundId === null || typeof lease.roundId === "number")
          ? { owner: lease.owner, expiresAt: lease.expiresAt, roundId: lease.roundId as number | null }
          : null;
      } catch { return null; }
    };

    const broadcast = (value: unknown) => {
      channel?.postMessage(value);
      if (canUseStorage) {
        try {
          localStorage.setItem(messageKey, JSON.stringify({ nonce: `${owner}:${Date.now()}`, value }));
          localStorage.removeItem(messageKey);
        }
        catch { /* BroadcastChannel remains available when storage writes fail. */ }
      }
    };

    const acceptData = (value: unknown) => {
      try { assertDashboardData(value); } catch { return; }
      const candidate = value;
      if (cancelled || !latestData.current || !sameDashboardScope(candidate, latestData.current)) return;
      if (!isNewerDashboardData(candidate, latestData.current)) return;
      latestData.current = candidate;
      setState((current) => ({ ...current, data: candidate, loading: false, error: null,
        stale: isStale(candidate.meta.fetchedAt, clock.nowMs()) }));
    };

    const handleMessage = (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const message = raw as Record<string, unknown>;
      if (message.type === "snapshot") acceptData(message.data);
    };
    const storageListener = (event: StorageEvent) => {
      if (event.key === messageKey && event.newValue) {
        try { handleMessage((JSON.parse(event.newValue) as { value?: unknown }).value); } catch { /* Ignore malformed cross-tab messages. */ }
      }
      if (event.key === leaseKey) elect();
    };
    const channelListener = (event: MessageEvent<unknown>) => handleMessage(event.data);
    channel?.addEventListener("message", channelListener);
    window.addEventListener("storage", storageListener);

    const publishCurrent = () => {
      const current = latestData.current;
      if (cancelled || !isLeader || !current) return;
      if (JSON.stringify([current.meta.network, current.meta.contractId, current.meta.roundId]) !== scopeKey) return;
      broadcast({ type: "snapshot", data: current });
    };
    const setLeader = (next: boolean) => {
      if (isLeader === next) return;
      isLeader = next;
      if (next) {
        publishCurrent();
        pollHandle = scheduler.setInterval(() => { void fetchData().then(publishCurrent); }, LIVE_POLL_INTERVAL_MS);
      } else if (pollHandle !== undefined) {
        scheduler.clear(pollHandle);
        pollHandle = undefined;
      }
    };
    const renew = () => {
      if (!canUseStorage || !isLeader) return;
      if (!mayClaimDashboardRefreshLease(readLease(), owner, clock.nowMs())) {
        setLeader(false);
        return;
      }
      try {
        localStorage.setItem(leaseKey, JSON.stringify(createDashboardRefreshLease(
          owner, clock.nowMs(), latestData.current?.meta.roundId ?? null,
        )));
        broadcast({ type: "heartbeat", owner, roundId: latestData.current?.meta.roundId ?? null });
      } catch { setLeader(true); }
    };
    function elect() {
      if (cancelled || !canUseStorage) return;
      const lease = readLease();
      if (isLeader && ownsDashboardRefreshLease(lease, owner, clock.nowMs())) return;
      if (!mayClaimDashboardRefreshLease(lease, owner, clock.nowMs())) {
        setLeader(false);
        return;
      }
      try {
        localStorage.setItem(leaseKey, JSON.stringify(createDashboardRefreshLease(
          owner, clock.nowMs(), latestData.current?.meta.roundId ?? null,
        )));
        if (verifyHandle !== undefined) scheduler.clear(verifyHandle);
        verifyHandle = scheduler.setTimeout(() => {
          verifyHandle = undefined;
          const confirmed = readLease();
          setLeader(ownsDashboardRefreshLease(confirmed, owner, clock.nowMs()));
        }, LEASE_VERIFY_MS);
      } catch { setLeader(true); }
    }
    if (requiresIndependentDashboardPolling(canUseStorage, Boolean(channel))) setLeader(true);
    else elect();
    electionHandle = scheduler.setInterval(elect, LEASE_RETRY_MS);
    renewalHandle = scheduler.setInterval(renew, Math.floor(LEASE_MS / 3));

    return () => {
      cancelled = true;
      if (verifyHandle !== undefined) scheduler.clear(verifyHandle);
      if (electionHandle !== undefined) scheduler.clear(electionHandle);
      if (renewalHandle !== undefined) scheduler.clear(renewalHandle);
      if (pollHandle !== undefined) scheduler.clear(pollHandle);
      window.removeEventListener("storage", storageListener);
      channel?.removeEventListener("message", channelListener);
      channel?.close();
      if (readLease()?.owner === owner) {
        try { localStorage.removeItem(leaseKey); } catch { /* Lease expires if storage becomes unavailable. */ }
      }
    };
  }, [fetchData, useFixture, scheduler, endpoint, scopeKey, clock]);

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
    source,
    ageMs: state.data && dataAgeMs(state.data.meta.fetchedAt, ageNowMs),
    refetch: fetchData,
  };
}
