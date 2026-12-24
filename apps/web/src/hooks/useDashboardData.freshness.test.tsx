// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime } from "@sub-rosa/time";

import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import type { DashboardData } from "../dashboard/types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let time = createFakeTime(Date.parse("2026-06-01T17:20:00.000Z"));

mock.module(new URL("../lib/time.tsx", import.meta.url).href, {
  namedExports: {
    useTime: () => time,
    TimeProvider: ({ children }: { children: unknown }) => children,
    systemTime: {},
  },
});

let payload: DashboardData = DASHBOARD_FIXTURE;
let fetchCalls = 0;

globalThis.fetch = (async () => {
  fetchCalls += 1;
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => payload,
  } as Response;
}) as typeof fetch;

const { useDashboardData } = await import("./useDashboardData");

function makeData(overrides: {
  contractId?: string;
  roundId?: number;
  fetchedAt: string;
  keeperLastActionAt?: string | null;
}): DashboardData {
  return {
    ...DASHBOARD_FIXTURE,
    meta: {
      ...DASHBOARD_FIXTURE.meta,
      contractId: overrides.contractId ?? DASHBOARD_FIXTURE.meta.contractId,
      roundId: overrides.roundId ?? DASHBOARD_FIXTURE.meta.roundId,
      fetchedAt: overrides.fetchedAt,
    },
    keeper: {
      ...DASHBOARD_FIXTURE.keeper,
      lastActionAt:
        overrides.keeperLastActionAt === undefined
          ? overrides.fetchedAt
          : overrides.keeperLastActionAt,
      actionHistory: [],
    },
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

test("hook freshness updates age locally, clears on round change, and cleans timers", async () => {
  time = createFakeTime(Date.parse("2026-06-01T17:20:00.000Z"));
  fetchCalls = 0;
  payload = makeData({
    roundId: 1,
    fetchedAt: "2026-06-01T17:20:00.000Z",
    keeperLastActionAt: "2026-06-01T17:19:30.000Z",
  });

  let result!: ReturnType<typeof useDashboardData>;
  function Harness() {
    result = useDashboardData({ endpoint: "https://dashboard.invalid/data" });
    return null;
  }

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  await flush();

  assert.ok(result.freshness);
  assert.equal(result.freshness.roundId, 1);
  assert.equal(
    result.freshness.sections.find((item) => item.key === "round")?.ageMs,
    0,
  );
  assert.equal(
    result.freshness.sections.find((item) => item.key === "keeper")?.ageMs,
    30_000,
  );
  assert.equal(fetchCalls, 1);

  // Age ticker advances the projection without any new network request.
  await act(async () => {
    time.scheduler.advance(5_000);
  });
  assert.equal(fetchCalls, 1);
  assert.ok(result.freshness);
  assert.equal(result.freshness.evaluatedAtMs, time.clock.nowMs());
  assert.equal(
    result.freshness.sections.find((item) => item.key === "round")?.ageMs,
    5_000,
  );

  // Switching round clears old observations: the new round has no keeper
  // timestamps, so keeper becomes unknown instead of keeping round 1's time.
  payload = makeData({
    roundId: 2,
    fetchedAt: "2026-06-01T17:20:04.000Z",
    keeperLastActionAt: null,
  });
  await act(async () => {
    result.refetch();
  });
  await flush();

  assert.equal(fetchCalls, 2);
  assert.ok(result.freshness);
  assert.equal(result.freshness.roundId, 2);
  const round = result.freshness.sections.find((item) => item.key === "round");
  const keeper = result.freshness.sections.find(
    (item) => item.key === "keeper",
  );
  assert.equal(round?.observedAt, "2026-06-01T17:20:04.000Z");
  assert.equal(keeper?.state, "unknown");
  assert.equal(keeper?.observedAt, null);

  // Switching contract also clears observations and re-keys the projection.
  payload = makeData({
    contractId: "CNEWCONTRACT",
    roundId: 2,
    fetchedAt: "2026-06-01T17:20:05.000Z",
  });
  await act(async () => {
    result.refetch();
  });
  await flush();

  assert.equal(result.freshness?.contractId, "CNEWCONTRACT");
  assert.equal(
    result.freshness?.sections.find((item) => item.key === "round")
      ?.observedAt,
    "2026-06-01T17:20:05.000Z",
  );

  // Unmount clears the age ticker, poll timer, stale timer, and drand timer.
  await act(async () => {
    renderer.unmount();
  });
  assert.equal(time.scheduler.pendingCount(), 0);

  const callsBefore = fetchCalls;
  await act(async () => {
    time.scheduler.advance(120_000);
  });
  assert.equal(fetchCalls, callsBefore);
});
