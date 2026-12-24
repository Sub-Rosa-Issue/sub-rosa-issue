// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import { buildDashboardSnapshot } from "../dashboard/snapshot";
import type { UseDashboardDataResult } from "../hooks/useDashboardData";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let hook: UseDashboardDataResult;
let refetches = 0;
mock.module(new URL("../hooks/useDashboardData.ts", import.meta.url).href, {
  namedExports: { useDashboardData: () => hook, isStale: () => false },
});
// chain.ts loads the wallet SDKs, which the dashboard does not use.
mock.module(new URL("../lib/chain.ts", import.meta.url).href, {
  namedExports: { LOGO_SRC: "/logo.svg" },
});
const { DashboardPage } = await import("./DashboardPage");

const FAILURE = "Failed to fetch dashboard data: offline";
const withData = {
  data: DASHBOARD_FIXTURE,
  snapshot: buildDashboardSnapshot(DASHBOARD_FIXTURE, true, false),
  loading: false,
};

let renderer: ReactTestRenderer;
async function render(overrides: Partial<UseDashboardDataResult>) {
  hook = {
    data: null,
    snapshot: null,
    freshness: null,
    source: "fixture",
    loading: false,
    error: null,
    stale: false,
    ageMs: null,
    refetch: () => {
      refetches++;
    },
    ...overrides,
  };
  await act(async () => {
    renderer = create(<DashboardPage goHome={() => {}} />);
  });
  return JSON.stringify(renderer.toJSON());
}
function clickButton(label: string) {
  const button = renderer.root.findAll((n) => n.type === "button" && n.children[0] === label)[0];
  assert.ok(button, `button "${label}" is rendered`);
  act(() => button.props.onClick());
}

beforeEach(() => {
  refetches = 0;
});
afterEach(async () => {
  await act(async () => renderer.unmount());
});

test("an outage keeps the cards visible with the data age and a retry action", async () => {
  const html = await render({ ...withData, error: FAILURE, stale: true, ageMs: 7 * 60_000 });
  assert.match(html, /dashboard-grid/);
  assert.match(html, /Showing the last successful data/);
  assert.match(html, /Last fetched 7 minutes ago/);
  assert.doesNotMatch(html, /Failed to Load Dashboard/);
  assert.doesNotMatch(html, /Data may be stale/, "one banner at a time");
  clickButton("Retry now");
  assert.equal(refetches, 1);
});

test("an initial load failure still blocks the page", async () => {
  const html = await render({ error: FAILURE });
  assert.match(html, /Failed to Load Dashboard/);
  assert.doesNotMatch(html, /dashboard-grid/);
  clickButton("Retry");
  assert.equal(refetches, 1);
});

test("the blocking error stays put while a retry is in flight", async () => {
  const html = await render({ error: FAILURE, loading: true });
  assert.match(html, /Failed to Load Dashboard/);
  assert.match(html, /Retrying\.\.\./);
  assert.doesNotMatch(html, /Loading dashboard/);
});

test("first load shows the spinner and healthy data shows no banner", async () => {
  assert.match(await render({ loading: true }), /Loading dashboard/);
  await act(async () => renderer.unmount());
  assert.doesNotMatch(await render({ ...withData, ageMs: 0 }), /dashboard-stale-banner/);
});

test("an unparseable fetch timestamp does not crash the banner", async () => {
  const data = {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, fetchedAt: "not-a-date" },
  };
  assert.match(await render({ ...withData, data, stale: true }), /Data age unknown/);
});
