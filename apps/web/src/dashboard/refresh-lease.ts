import type { DashboardData } from "./types";

export const DASHBOARD_LEASE_MS = 15_000;

export interface DashboardRefreshLease {
  owner: string;
  expiresAt: number;
  roundId: number | null;
}

/** Keep endpoint credentials and paths out of cross-tab storage keys. */
export function dashboardRefreshNetworkKey(endpoint: string): string {
  let hash = 0x811c9dc5;
  for (const character of endpoint) {
    hash ^= character.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function createDashboardRefreshLease(
  owner: string,
  nowMs: number,
  roundId: number | null,
): DashboardRefreshLease {
  return { owner, expiresAt: nowMs + DASHBOARD_LEASE_MS, roundId };
}

export function mayClaimDashboardRefreshLease(
  lease: DashboardRefreshLease | null,
  owner: string,
  nowMs: number,
): boolean {
  return lease === null || lease.owner === owner || lease.expiresAt <= nowMs;
}

export function ownsDashboardRefreshLease(
  lease: DashboardRefreshLease | null,
  owner: string,
  nowMs: number,
): boolean {
  return lease?.owner === owner && lease.expiresAt > nowMs;
}

export function sameDashboardScope(a: DashboardData, b: DashboardData): boolean {
  return a.meta.network === b.meta.network &&
    a.meta.contractId === b.meta.contractId && a.meta.roundId === b.meta.roundId;
}

export function isNewerDashboardData(
  candidate: DashboardData,
  current: DashboardData | null,
): boolean {
  if (!Number.isFinite(Date.parse(candidate.meta.fetchedAt))) return false;
  if (!current) return true;
  if (candidate.meta.contractId !== current.meta.contractId) return false;
  if (candidate.meta.network !== current.meta.network) return false;
  if (candidate.meta.roundId !== current.meta.roundId) return candidate.meta.roundId > current.meta.roundId;
  const candidateTime = Date.parse(candidate.meta.fetchedAt);
  const currentTime = Date.parse(current.meta.fetchedAt);
  return Number.isFinite(candidateTime) && candidateTime > currentTime;
}

/** With neither browser primitive, every tab must poll independently. */
export function requiresIndependentDashboardPolling(storage: boolean, _broadcastChannel: boolean): boolean {
  return !storage;
}
