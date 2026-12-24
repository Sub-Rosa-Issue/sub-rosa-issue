// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { DASHBOARD_FIXTURE } from "../../dashboard/fixture";
import type { DashboardData } from "../../dashboard/types";
import { projectDashboardFreshness } from "../../dashboard/freshness";
import { FreshnessBreakdown } from "./FreshnessBreakdown";

const NOW_MS = Date.parse("2026-06-01T17:20:00.000Z");

test("renders an accessible section breakdown with source distinction", () => {
  const freshness = projectDashboardFreshness(DASHBOARD_FIXTURE, {
    nowMs: NOW_MS,
    source: "fixture",
  });
  const html = renderToStaticMarkup(
    <FreshnessBreakdown freshness={freshness} />,
  );

  assert.match(html, /aria-labelledby="dashboard-freshness-heading"/);
  assert.match(html, /id="dashboard-freshness-heading">Data freshness</);
  assert.match(html, /Fixture data/);
  assert.match(html, /<th scope="col">Section<\/th>/);
  assert.match(html, /<th scope="col">Last observed<\/th>/);
  assert.match(html, /<th scope="col">Age<\/th>/);
  assert.match(html, /<th scope="col">Source<\/th>/);
  assert.match(html, /<th scope="col">Status<\/th>/);
  assert.match(html, /<th scope="row">Round Status<\/th>/);
  assert.match(html, /<th scope="row">Keeper Status<\/th>/);
  assert.match(html, /<th scope="row">Bidder Progress<\/th>/);
  assert.match(html, /<th scope="row">Settlement<\/th>/);
  assert.match(html, /dateTime="2026-06-01T17:14:46.200Z"/i);
  assert.match(html, /Stale/);
  assert.match(html, /Unknown/);
  assert.match(html, /5m ago/);
});

test("renders live source and fresh/future indicators", () => {
  const data: DashboardData = {
    ...DASHBOARD_FIXTURE,
    meta: {
      ...DASHBOARD_FIXTURE.meta,
      fetchedAt: "2026-06-01T17:25:00.000Z",
    },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt: null,
      actionHistory: [],
    },
  };
  const freshness = projectDashboardFreshness(data, {
    nowMs: NOW_MS,
    source: "live",
  });
  const html = renderToStaticMarkup(
    <FreshnessBreakdown freshness={freshness} />,
  );

  assert.match(html, /Live data/);
  assert.doesNotMatch(html, /Fixture data/);
  assert.match(html, /In the future/);
  assert.match(html, /Fresh/);
  assert.match(html, /dashboard-freshness-indicator unknown/);
  assert.match(html, /<span>Unknown<\/span>/);
});
