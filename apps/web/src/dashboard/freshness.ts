// Copyright (c) 2026 Sub Rosa contributors
//
// Typed freshness projection for public dashboard sections.
//
// Each section is evaluated from the timestamps that actually exist in the
// dashboard payload.  When a section has no usable timestamp (or its evidence
// is absent), the projection reports an explicit "unknown" state instead of
// guessing.  Future timestamps are clamped to zero age and treated as fresh.

import type { DashboardData } from "./types";

export const DASHBOARD_STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
export const FRESHNESS_AGE_TICK_MS = 1000; // 1 second, local only

export type FreshnessSource = "fixture" | "live";
export type FreshnessState = "fresh" | "stale" | "unknown";
export type DashboardSectionKey = "round" | "keeper" | "bidders" | "settlement";

export interface FreshnessSection {
  key: DashboardSectionKey;
  label: string;
  observedAt: string | null;
  observedAtMs: number | null;
  source: FreshnessSource;
  state: FreshnessState;
  ageMs: number | null;
  future: boolean;
}

export interface DashboardFreshness {
  contractId: string;
  roundId: number;
  source: FreshnessSource;
  evaluatedAtMs: number;
  staleThresholdMs: number;
  sections: FreshnessSection[];
  hasStale: boolean;
  hasUnknown: boolean;
}

export interface FreshnessProjectionOptions {
  nowMs: number;
  source: FreshnessSource;
  staleThresholdMs?: number;
}

interface ParsedTimestamp {
  iso: string;
  ms: number;
}

function parseTimestamp(value: string | null | undefined): ParsedTimestamp | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return { iso: value, ms };
}

function latestKeeperTimestamp(data: DashboardData): string | null {
  let latest: ParsedTimestamp | null = null;
  const candidates: Array<string | null | undefined> = [
    data.keeper.lastActionAt,
    ...data.keeper.actionHistory.map((action) => action.timestamp),
  ];

  for (const candidate of candidates) {
    const parsed = parseTimestamp(candidate);
    if (parsed && (!latest || parsed.ms > latest.ms)) {
      latest = parsed;
    }
  }

  return latest?.iso ?? null;
}

function sectionTimestamp(
  data: DashboardData,
  key: DashboardSectionKey,
): string | null {
  switch (key) {
    case "round":
      return data.meta.fetchedAt ?? null;
    case "keeper":
      return latestKeeperTimestamp(data);
    case "bidders":
      // Bidders carry no per-section observation timestamp.
      return null;
    case "settlement":
      // Settlement carries no observation timestamp; absence stays unknown.
      return null;
  }
}

function buildSection(
  key: DashboardSectionKey,
  label: string,
  data: DashboardData,
  options: Required<FreshnessProjectionOptions>,
): FreshnessSection {
  const observed = parseTimestamp(sectionTimestamp(data, key));

  if (!observed) {
    return {
      key,
      label,
      observedAt: null,
      observedAtMs: null,
      source: options.source,
      state: "unknown",
      ageMs: null,
      future: false,
    };
  }

  const future = observed.ms > options.nowMs;
  const ageMs = future ? 0 : options.nowMs - observed.ms;
  const state: FreshnessState =
    ageMs > options.staleThresholdMs ? "stale" : "fresh";

  return {
    key,
    label,
    observedAt: observed.iso,
    observedAtMs: observed.ms,
    source: options.source,
    state,
    ageMs,
    future,
  };
}

/**
 * Build a freshness projection for every public dashboard section.
 *
 * - `round` uses `meta.fetchedAt`.
 * - `keeper` uses the newest valid `keeper.lastActionAt` / action timestamp.
 * - `bidders` and `settlement` have no section timestamps and stay `unknown`.
 * - Any missing, empty, or unparseable timestamp is `unknown`.
 * - A future timestamp has `ageMs: 0`, `future: true`, and is `fresh`.
 */
export function projectDashboardFreshness(
  data: DashboardData,
  options: FreshnessProjectionOptions,
): DashboardFreshness {
  const resolved: Required<FreshnessProjectionOptions> = {
    nowMs: options.nowMs,
    source: options.source,
    staleThresholdMs:
      options.staleThresholdMs ?? DASHBOARD_STALE_THRESHOLD_MS,
  };

  const definitions: Array<{ key: DashboardSectionKey; label: string }> = [
    { key: "round", label: "Round Status" },
    { key: "keeper", label: "Keeper Status" },
    { key: "bidders", label: "Bidder Progress" },
    { key: "settlement", label: "Settlement" },
  ];

  const sections = definitions.map(({ key, label }) =>
    buildSection(key, label, data, resolved),
  );

  return {
    contractId: data.meta.contractId,
    roundId: data.meta.roundId,
    source: resolved.source,
    evaluatedAtMs: resolved.nowMs,
    staleThresholdMs: resolved.staleThresholdMs,
    sections,
    hasStale: sections.some((section) => section.state === "stale"),
    hasUnknown: sections.some((section) => section.state === "unknown"),
  };
}

/** Compact human-readable age text for a freshness section. */
export function formatFreshnessAge(
  ageMs: number | null,
  future = false,
): string {
  if (ageMs === null) return "Unknown";
  if (future) return "In the future";
  if (ageMs < 1000) return "just now";

  const seconds = Math.floor(ageMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
