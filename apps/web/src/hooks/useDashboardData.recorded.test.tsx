// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime } from "@sub-rosa/time";

import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import type { DashboardData } from "../dashboard/types";
import { TimeProvider } from "../lib/time";
import {
  useDashboardData,
  type UseDashboardDataResult,
} from "./useDashboardData";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fake = createFakeTime(Date.parse("2026-06-15T12:00:00.000Z"));

function liveSnapshot(roundId: number): DashboardData {
  const snapshot = structuredClone(DASHBOARD_FIXTURE);
  snapshot.meta.roundId = roundId;
  return snapshot;
}

function sealedSnapshot(roundId: number): DashboardData {
  const snapshot = structuredClone(DASHBOARD_FIXTURE);
  snapshot.meta.roundId = roundId;
  snapshot.round.status = "Open";
  snapshot.round.winner = null;
  snapshot.round.winningBid = null;
  snapshot.bidders = snapshot.bidders.map((bidder) => ({
    ...bidder,
    revealed: false,
    valid: true,
    bidUsdc: 700,
  }));
  return snapshot;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function responseFor(data: DashboardData): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => data,
  } as Response;
}

async function mount(
  endpoint: string,
): Promise<{
  result: () => UseDashboardDataResult;
  unmount: () => Promise<void>;
}> {
  let current!: UseDashboardDataResult;
  let renderer!: ReactTestRenderer;

  function Harness() {
    current = useDashboardData({ endpoint });
    return null;
  }

  await act(async () => {
    renderer = create(
      createElement(
        TimeProvider,
        { value: fake },
        createElement(Harness),
      ),
    );
  });

  return {
    result: () => current,
    unmount: () => act(async () => renderer.unmount()),
  };
}

test("importing a snapshot pauses polling, hides sealed values, and ignores a pending live refresh", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<Deferred<Response>> = [];
  globalThis.fetch = (() => {
    const pending = deferred<Response>();
    requests.push(pending);
    return pending.promise;
  }) as typeof fetch;

  const harness = await mount("https://example.com/dashboard.json");
  try {
    assert.equal(requests.length, 1, "mount starts one live refresh");
    await act(async () => {
      requests[0]!.resolve(responseFor(liveSnapshot(1)));
    });
    assert.equal(harness.result().data?.meta.roundId, 1);
    assert.equal(harness.result().source, "live");

    await act(async () => {
      harness.result().refetch();
    });
    assert.equal(requests.length, 2, "refresh starts a second live request");

    const recorded = sealedSnapshot(99);
    await act(async () => {
      harness.result().importSnapshot(recorded);
    });

    assert.equal(harness.result().source, "recorded");
    assert.equal(harness.result().recordedAt, recorded.meta.fetchedAt);
    assert.equal(harness.result().data?.meta.roundId, 99);
    assert.equal(harness.result().snapshot?.phase, "Open");
    assert.equal(harness.result().data?.round.winner, null);
    assert.ok(
      harness.result().data?.bidders.every((bidder) => bidder.bidUsdc === null),
      "sealed bid values must stay hidden",
    );

    await act(async () => {
      fake.scheduler.advance(30_000);
    });
    assert.equal(requests.length, 2, "live polling is paused during inspection");

    // The refresh that started before inspection must not overwrite it.
    await act(async () => {
      requests[1]!.resolve(responseFor(liveSnapshot(2)));
    });
    assert.equal(harness.result().data?.meta.roundId, 99);
    assert.equal(harness.result().source, "recorded");

    // Exiting restores the pre-inspection live view and resumes polling.
    await act(async () => {
      harness.result().exitInspection();
    });
    assert.equal(harness.result().source, "live");
    assert.equal(harness.result().data?.meta.roundId, 1);

    assert.equal(requests.length, 3, "exit resumes the live poll");
    await act(async () => {
      requests[2]!.resolve(responseFor(liveSnapshot(3)));
    });
    assert.equal(harness.result().data?.meta.roundId, 3);
  } finally {
    await harness.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("a live response arriving during inspection is discarded", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<Deferred<Response>> = [];
  globalThis.fetch = (() => {
    const pending = deferred<Response>();
    requests.push(pending);
    return pending.promise;
  }) as typeof fetch;

  const harness = await mount("https://example.com/dashboard.json");
  try {
    await act(async () => {
      harness.result().importSnapshot(sealedSnapshot(7));
    });

    assert.equal(requests.length, 1, "the initial live request is still pending");
    await act(async () => {
      requests[0]!.resolve(responseFor(liveSnapshot(8)));
    });

    assert.equal(harness.result().source, "recorded");
    assert.equal(harness.result().data?.meta.roundId, 7);
  } finally {
    await harness.unmount();
    globalThis.fetch = originalFetch;
  }
});
