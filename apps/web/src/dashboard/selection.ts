// Copyright (c) 2026 Sub Rosa contributors
import type { DashboardSection, PublicRoundSelection, RecentRoundContext } from "./types";

export const DASHBOARD_SECTIONS: readonly DashboardSection[] = [
  "round-status",
  "keeper-status",
  "bidder-progress",
  "settlement",
];

export function parseDashboardSelection(
  hash: string,
  configuredNetwork?: string,
  configuredContractId?: string,
): PublicRoundSelection | null {
  const queryStart = hash.indexOf("?");
  if (queryStart < 0) return null;
  const params = new URLSearchParams(hash.slice(queryStart + 1));
  const allowed = new Set(["round", "network", "contract", "section", "focus"]);
  for (const key of params.keys()) {
    if (!allowed.has(key)) return null;
  }
  if ([...params.keys()].some((key) => params.getAll(key).length !== 1)) return null;

  const rawRound = params.get("round");
  const network = params.get("network");
  const contractId = params.get("contract");
  if (!rawRound || !network || !contractId) return null;
  if (!/^\d+$/.test(rawRound)) return null;
  const roundId = Number(rawRound);
  if (!Number.isSafeInteger(roundId) || roundId < 1) return null;
  if (network.length > 200 || contractId.length > 200) return null;
  if (configuredNetwork && network !== configuredNetwork) return null;
  if (configuredContractId && contractId !== configuredContractId) return null;

  const sectionRaw = params.get("section");
  const section =
    sectionRaw && DASHBOARD_SECTIONS.includes(sectionRaw as DashboardSection)
      ? (sectionRaw as DashboardSection)
      : undefined;
  const focus = params.get("focus");
  if (focus && (focus.length > 100 || !/^[-a-zA-Z0-9_:.]+$/.test(focus))) return null;
  return { roundId, network, contractId, ...(section ? { section } : {}), ...(focus ? { focus } : {}) };
}

export function serializeDashboardSelection(selection: PublicRoundSelection): string {
  if (!Number.isSafeInteger(selection.roundId) || selection.roundId < 1) {
    throw new Error("round must be a positive safe integer");
  }
  if (!selection.network.trim() || !selection.contractId.trim()) {
    throw new Error("network and contract are required");
  }
  const params = new URLSearchParams({
    round: String(selection.roundId),
    network: selection.network,
    contract: selection.contractId,
  });
  if (selection.section && DASHBOARD_SECTIONS.includes(selection.section)) {
    params.set("section", selection.section);
  }
  if (selection.focus) params.set("focus", selection.focus);
  return `#/dashboard?${params.toString()}`;
}

export const parseDashboardUrl = parseDashboardSelection;
export const serializeDashboardUrl = serializeDashboardSelection;
