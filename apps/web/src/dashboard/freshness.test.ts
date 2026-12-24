// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";

import { DASHBOARD_FIXTURE } from "./fixture";
import type { DashboardData } from "./types";
import {
  DASHBOARD_STALE_THRESHOLD_MS,
  formatFreshnessAge,
  projectDashboardFreshness,
} from "./freshness";

const NOW_MS = Date.parse("2026-06-01T17:20:00.000Z");

function section(
  freshness: ReturnType<typeof projectDashboardFreshness>,
  key: "round" | "keeper" | "bidders" | "settlement",
) {
  const found = freshness.sections.find((item) => item.key === key);
  assert.ok(found, `expected section ${key}`);
  return found;
}

test("projects all public dashboard sections with typed fields", () => {
  const freshness = projectDashboardFreshness(DASHBOARD_FIXTURE, {
    nowMs: NOW_MS,
    source: "fixture",
  });

  assert.equal(freshness.contractId, DASHBOARD_FIXTURE.meta.contractId);
  assert.equal(freshness.roundId, DASHBOARD_FIXTURE.meta.roundId);
  assert.equal(freshness.source, "fixture");
  assert.equal(freshness.evaluatedAtMs, NOW_MS);
  assert.equal(freshness.staleThresholdMs, DASHBOARD_STALE_THRESHOLD_MS);
  assert.deepEqual(
    freshness.sections.map((item) => item.key),
    ["round", "keeper", "bidders", "settlement"],
  );
  for (const item of freshness.sections) {
    assert.equal(item.source, "fixture");
  }
});

test("partial snapshot: missing keeper timestamps stay unknown while round is fresh", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, fetchedAt: "2026-06-01T17:19:30.000Z" },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: null,
      actionHistory: [],
    },
    settlement: null,
  };
  const freshness = projectDashboardFreshness(data, {
    nowMs: NOW_MS,
    source: "live",
  });

  const round = section(freshness, "round");
  assert.equal(round.state, "fresh");
  assert.equal(round.ageMs, 30_000);
  assert.equal(round.source, "live");

  const keeper = section(freshness, "keeper");
  assert.equal(keeper.state, "unknown");
  assert.equal(keeper.observedAt, null);
  assert.equal(keeper.ageMs, null);

  const bidders = section(freshness, "bidders");
  assert.equal(bidders.state, "unknown");
  assert.equal(bidders.observedAt, null);

  const settlement = section(freshness, "settlement");
  assert.equal(settlement.state, "unknown");

  assert.equal(freshness.hasUnknown, true);
  assert.equal(freshness.hasStale, false);
});

test("keeper uses lastActionAt and falls back to newest action history timestamp", () => {
  const withLastAction: DashboardData = {
    ...DASHBOARD_FIXTURE,
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: "2026-06-01T17:19:00.000Z",
    },
  };
  assert.equal(
    section(
      projectDashboardFreshness(withLastAction, {
        nowMs: NOW_MS,
        source: "live",
      }),
      "keeper",
    ).observedAt,
    "2026-06-01T17:19:00.000Z",
  );

  const historyOnly: DashboardData = {
    ...DASHBOARD_FIXTURE,
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: null,
      actionHistory: [
        {
          timestamp: "2026-06-01T17:10:00.000Z",
          action: "open",
          success: true,
        },
        {
          timestamp: "2026-06-01T17:18:00.000Z",
          action: "clear",
          success: true,
        },
      ],
    },
  };
  const keeper = section(
    projectDashboardFreshness(historyOnly, { nowMs: NOW_MS, source: "live" }),
    "keeper",
  );
  assert.equal(keeper.observedAt, "2026-06-01T17:18:00.000Z");
  assert.equal(keeper.ageMs, 120_000);
  assert.equal(keeper.state, "fresh");
});

test("invalid or empty timestamps produce an explicit unknown state", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, fetchedAt: "not-a-date" },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: "",
      actionHistory: [
        { timestamp: "garbage", action: "clear", success: true },
      ],
    },
  };
  const freshness = projectDashboardFreshness(data, {
    nowMs: NOW_MS,
    source: "fixture",
  });
  assert.equal(section(freshness, "round").state, "unknown");
  assert.equal(section(freshness, "keeper").state, "unknown");
});

test("stale threshold: fresh at the boundary, stale one millisecond past it", () => {
  const atBoundary: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: {
      ...DASHBOARD_FIXTURE.meta,
      fetchedAt: new Date(NOW_MS - DASHBOARD_STALE_THRESHOLD_MS).toISOString(),
    },
  };
  assert.equal(
    section(
      projectDashboardFreshness(atBoundary, { nowMs: NOW_MS, source: "live" }),
      "round",
    ).state,
    "fresh",
  );

  const pastBoundary: DashboardData = {
    ...atBoundary,
    meta: {
      ...atBoundary.meta,
      fetchedAt: new Date(
        NOW_MS - DASHBOARD_STALE_THRESHOLD_MS - 1,
      ).toISOString(),
    },
  };
  const freshness = projectDashboardFreshness(pastBoundary, {
    nowMs: NOW_MS,
    source: "live",
  });
  assert.equal(section(freshness, "round").state, "stale");
  assert.equal(freshness.hasStale, true);
});

test("future timestamps are fresh with zero age and a future flag", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, fetchedAt: "2026-06-01T17:25:00.000Z" },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: "2026-06-01T17:21:00.000Z",
    },
  };
  const freshness = projectDashboardFreshness(data, {
    nowMs: NOW_MS,
    source: "live",
  });

  const round = section(freshness, "round");
  assert.equal(round.state, "fresh");
  assert.equal(round.ageMs, 0);
  assert.equal(round.future, true);
  assert.equal(round.observedAtMs, Date.parse("2026-06-01T17:25:00.000Z"));

  const keeper = section(freshness, "keeper");
  assert.equal(keeper.state, "fresh");
  assert.equal(keeper.ageMs, 0);
  assert.equal(keeper.future, true);
  assert.equal(freshness.hasStale, false);
});

test("re-projecting at a later time ages observations into stale without new data", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, fetchedAt: "2026-06-01T17:20:00.000Z" },
  };
  const initial = projectDashboardFreshness(data, {
    nowMs: NOW_MS,
    source: "fixture",
  });
  assert.equal(section(initial, "round").state, "fresh");

  const later = projectDashboardFreshness(data, {
    nowMs: NOW_MS + DASHBOARD_STALE_THRESHOLD_MS + 1,
    source: "fixture",
  });
  assert.equal(section(later, "round").state, "stale");
  assert.equal(
    section(later, "round").ageMs,
    DASHBOARD_STALE_THRESHOLD_MS + 1,
  );
});

test("switching rounds or contracts replaces observations from the previous identity", () => {
  const roundOne: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: {
      ...DASHBOARD_FIXTURE.meta,
      roundId: 1,
      fetchedAt: "2026-06-01T17:19:00.000Z",
    },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: "2026-06-01T17:18:30.000Z",
    },
  };
  const roundTwo: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: {
      ...DASHBOARD_FIXTURE.meta,
      contractId: "CNEWCONTRACT",
      roundId: 2,
      fetchedAt: "2026-06-01T17:19:45.000Z",
    },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: null,
      actionHistory: [],
    },
  };

  const first = projectDashboardFreshness(roundOne, {
    nowMs: NOW_MS,
    source: "live",
  });
  assert.equal(first.roundId, 1);
  assert.equal(section(first, "keeper").state, "fresh");

  const second = projectDashboardFreshness(roundTwo, {
    nowMs: NOW_MS,
    source: "live",
  });
  assert.equal(second.roundId, 2);
  assert.equal(second.contractId, "CNEWCONTRACT");
  assert.equal(
    section(second, "round").observedAt,
    "2026-06-01T17:19:45.000Z",
  );
  assert.equal(section(second, "keeper").state, "unknown");
  assert.equal(section(second, "keeper").observedAt, null);

  const observedTimes = second.sections
    .map((item) => item.observedAt)
    .filter((value): value is string => value !== null);
  assert.ok(!observedTimes.includes("2026-06-01T17:18:30.000Z"));
  assert.ok(!observedTimes.includes("2026-06-01T17:19:00.000Z"));
});

test("formatFreshnessAge formats compact ages and unknown values", () => {
  assert.equal(formatFreshnessAge(null), "Unknown");
  assert.equal(formatFreshnessAge(0), "just now");
  assert.equal(formatFreshnessAge(999), "just now");
  assert.equal(formatFreshnessAge(1000), "1s ago");
  assert.equal(formatFreshnessAge(90_000), "1m ago");
  assert.equal(formatFreshnessAge(2 * 60 * 60 * 1000), "2h ago");
  assert.equal(formatFreshnessAge(3 * 24 * 60 * 60 * 1000), "3d ago");
  assert.equal(formatFreshnessAge(0, true), "In the future");
});
