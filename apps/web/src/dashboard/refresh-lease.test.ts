import assert from "node:assert/strict";
import { test } from "node:test";

import { DASHBOARD_FIXTURE } from "./fixture";
import {
  sameDashboardScope, createDashboardRefreshLease, dashboardRefreshNetworkKey, isNewerDashboardData, mayClaimDashboardRefreshLease,
  ownsDashboardRefreshLease, requiresIndependentDashboardPolling,
} from "./refresh-lease";

test("simultaneous startup converges on the owner left in shared storage", () => {
  assert.equal(mayClaimDashboardRefreshLease(null, "tab-a", 100), true);
  assert.equal(mayClaimDashboardRefreshLease(null, "tab-b", 100), true);
  const finalStoredLease = createDashboardRefreshLease("tab-b", 100, 7);
  assert.equal(ownsDashboardRefreshLease(finalStoredLease, "tab-a", 140), false);
  assert.equal(ownsDashboardRefreshLease(finalStoredLease, "tab-b", 140), true);
});

test("a closed leader's bounded lease expires and a follower can take over", () => {
  const lease = createDashboardRefreshLease("closed-tab", 100, 7);
  assert.equal(mayClaimDashboardRefreshLease(lease, "follower", lease.expiresAt - 1), false);
  assert.equal(mayClaimDashboardRefreshLease(lease, "follower", lease.expiresAt), true);
  assert.equal(ownsDashboardRefreshLease(lease, "closed-tab", lease.expiresAt), false);
});

test("older rounds, timestamps, and different networks cannot replace current data", () => {
  const current = { ...DASHBOARD_FIXTURE, meta: { ...DASHBOARD_FIXTURE.meta, roundId: 8, fetchedAt: "2026-06-15T12:00:00.000Z" } };
  assert.equal(isNewerDashboardData({ ...current, meta: { ...current.meta, roundId: 7 } }, current), false);
  assert.equal(isNewerDashboardData({ ...current, meta: { ...current.meta, fetchedAt: "2026-06-15T11:59:00.000Z" } }, current), false);
  assert.equal(isNewerDashboardData({ ...current, meta: { ...current.meta, network: "other" } }, current), false);
  const nextRound = { ...current, meta: { ...current.meta, roundId: 9 } };
  // A direct endpoint refresh can advance, but a peer cannot switch our round.
  assert.equal(isNewerDashboardData(nextRound, current), true);
  assert.equal(sameDashboardScope(nextRound, current), false);
  assert.equal(sameDashboardScope({ ...current, meta: { ...current.meta, contractId: "other" } }, current), false);
  assert.equal(sameDashboardScope(current, current), true);
});

test("tabs without browser messaging and storage keep polling independently", () => {
  assert.equal(requiresIndependentDashboardPolling(false, false), true);
  assert.equal(requiresIndependentDashboardPolling(true, false), false);
  assert.equal(requiresIndependentDashboardPolling(false, true), true);
});

test("cross-tab keys do not store endpoint credentials or paths", () => {
  const key = dashboardRefreshNetworkKey("https://user:secret@example.test/private/token");
  assert.match(key, /^[0-9a-f]{8}$/);
  assert.equal(key.includes("secret"), false);
  assert.equal(key.includes("token"), false);
});
