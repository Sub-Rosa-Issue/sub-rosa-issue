// Copyright (c) 2026 Sub Rosa contributors
import type { DashboardSection, RecentRoundContext } from "./types";

export const RECENT_ROUNDS_LIMIT = 5;

export function recentRoundsKey(network: string, contractId: string): string {
  return `sub-rosa:dashboard:recent:${encodeURIComponent(network)}:${encodeURIComponent(contractId)}`;
}

export function readRecentRounds(
  storage: Pick<Storage, "getItem">,
  network: string,
  contractId: string,
): RecentRoundContext[] {
  try {
    const raw = storage.getItem(recentRoundsKey(network, contractId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const candidate = item as Partial<RecentRoundContext>;
      if (!Number.isSafeInteger(candidate.roundId) || (candidate.roundId ?? 0) < 1) return [];
      if (!["round-status", "keeper-status", "bidder-progress", "settlement"].includes(candidate.section ?? "")) return [];
      return [{ roundId: candidate.roundId!, section: candidate.section as DashboardSection, ...(typeof candidate.focus === "string" ? { focus: candidate.focus } : {}) }];
    }).slice(0, RECENT_ROUNDS_LIMIT);
  } catch {
    return [];
  }
}

export function rememberRecentRound(
  storage: Pick<Storage, "setItem">,
  network: string,
  contractId: string,
  context: RecentRoundContext,
): RecentRoundContext[] {
  const current = readRecentRounds(storage as unknown as Pick<Storage, "getItem">, network, contractId);
  const next = [context, ...current.filter((item) => item.roundId !== context.roundId)]
    .slice(0, RECENT_ROUNDS_LIMIT);
  storage.setItem(recentRoundsKey(network, contractId), JSON.stringify(next));
  return next;
}

export function clearRecentRounds(
  storage: Pick<Storage, "removeItem">,
  network: string,
  contractId: string,
): void {
  storage.removeItem(recentRoundsKey(network, contractId));
}
