// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime } from "@sub-rosa/time";

import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import type { DashboardData } from "../dashboard/types";
import { TimeProvider } from "../lib/time";
import {
  useDashboardData,
  type DashboardRefreshMode,
  type UseDashboardDataResult,
} from "./useDashboardData";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const START_MS = Date.parse("2026-06-01T18:00:00.000Z");
const ENDPOINT = "https://dashboard.invalid/data";
let time = createFakeTime(START_MS);

class FakeDocument {
  visibilityState: DocumentVisibilityState = "visible";
  private listeners = new Set<() => void>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === "visibilitychange" && typeof listener === "function") {
      this.listeners.add(listener as () => void);
    }
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === "visibilitychange" && typeof listener === "function") {
      this.listeners.delete(listener as () => void);
    }
  }

  setVisibility(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    for (const listener of this.listeners) listener();
  }
}

const fakeDocument = new FakeDocument();
Object.assign(globalThis, { document: fakeDocument });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  fakeDocument.visibilityState = "visible";
  time = createFakeTime(START_MS);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function response(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => data,
  } as Response;
}

function failedResponse(status = 503): Response {
  return {
    ok: false,
    status,
    statusText: "Service Unavailable",
    json: async () => ({}),
  } as Response;
}

function dashboardFor(roundId: number, fetchedAt = time.clock.toISOString()): DashboardData {
  const data = structuredClone(DASHBOARD_FIXTURE) as DashboardData;
  data.meta.roundId = roundId;
  data.meta.fetchedAt = fetchedAt;
  data.round.revealRound = 100 + roundId;
  return data;
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(options: {
  initialMode?: DashboardRefreshMode;
} = {}) {
  let result!: UseDashboardDataResult;
  let renderer!: ReactTestRenderer;
  function Harness() {
    result = useDashboardData({
      endpoint: ENDPOINT,
      refreshMode: options.initialMode ?? "manual",
    });
    return null;
  }
  await act(async () => {
    renderer = create(
      createElement(TimeProvider, { value: time }, createElement(Harness)),
    );
  });
  return {
    get result() {
      return result;
    },
    unmount: () => act(async () => renderer.unmount()),
  };
}

test("automatic polling pauses while hidden and coalesces one refresh on return", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return response(dashboardFor(1));
  }) as typeof fetch;

  const h = await mount({ initialMode: "auto" });
  await settle();
  const initialCalls = calls;
  assert.ok(initialCalls >= 1);

  await act(async () => fakeDocument.setVisibility("hidden"));
  await act(async () => time.scheduler.advance(30_000));
  await settle();
  assert.equal(calls, initialCalls, "hidden page must not poll");

  await act(async () => fakeDocument.setVisibility("visible"));
  await settle();
  assert.equal(calls, initialCalls + 1, "returning coalesces exactly one refresh");

  await act(async () => time.scheduler.advance(30_000));
  await settle();
  assert.equal(calls, initialCalls + 2, "polling resumes once visible");
  await h.unmount();
});

test("low-bandwidth mode stops polling and updates only on demand", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return response(dashboardFor(1));
  }) as typeof fetch;

  const h = await mount({ initialMode: "auto" });
  await settle();
  await act(async () => time.scheduler.advance(30_000));
  await settle();
  const beforeSwitch = calls;
  assert.ok(beforeSwitch >= 2);

  await act(async () => h.result.setRefreshMode("manual"));
  await act(async () => time.scheduler.advance(120_000));
  await settle();
  assert.equal(calls, beforeSwitch, "manual mode must not poll");

  await act(async () => h.result.refetch());
  await settle();
  assert.equal(calls, beforeSwitch + 1);
  await h.unmount();
});

test("manual refresh during a pending request coalesces into one follow-up", async () => {
  const first = deferred<Response>();
  const second = deferred<Response>();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return calls === 1 ? first.promise : second.promise;
  }) as typeof fetch;

  const h = await mount({ initialMode: "manual" });
  assert.equal(calls, 1);

  await act(async () => {
    h.result.refetch();
    h.result.refetch();
  });
  assert.equal(calls, 1, "pending request absorbs manual clicks");

  await act(async () => {
    first.resolve(response(dashboardFor(1)));
    await first.promise;
  });
  await settle();
  assert.equal(calls, 2, "exactly one follow-up starts");
  assert.equal(h.result.data?.meta.roundId, 1);

  await act(async () => {
    second.resolve(response(dashboardFor(2)));
    await second.promise;
  });
  await settle();
  assert.equal(h.result.data?.meta.roundId, 2);
  assert.equal(calls, 2);
  assert.equal(h.result.lastSuccessfulRefreshAt, time.clock.toISOString());
  await h.unmount();
});

test("a failed refresh keeps the last successful data and timestamp", async () => {
  globalThis.fetch = (async () => response(dashboardFor(1))) as typeof fetch;
  const h = await mount({ initialMode: "manual" });
  await settle();
  const timestamp = h.result.lastSuccessfulRefreshAt;
  assert.ok(h.result.data);
  assert.equal(h.result.error, null);

  globalThis.fetch = (async () => failedResponse()) as typeof fetch;
  await act(async () => h.result.refetch());
  await settle();

  assert.equal(h.result.data?.meta.roundId, 1);
  assert.match(h.result.error ?? "", /Failed to fetch dashboard data/);
  assert.equal(h.result.lastSuccessfulRefreshAt, timestamp);
  await h.unmount();
});

test("stale responses cannot overwrite data after switching refresh modes", async () => {
  const old = deferred<Response>();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return old.promise;
  }) as typeof fetch;

  const h = await mount({ initialMode: "auto" });
  assert.equal(calls, 1);

  await act(async () => h.result.setRefreshMode("manual"));
  globalThis.fetch = (async () => response(dashboardFor(2))) as typeof fetch;
  await act(async () => h.result.refetch());
  await settle();
  assert.equal(h.result.data?.meta.roundId, 2);

  await act(async () => {
    old.resolve(response(dashboardFor(1)));
    await old.promise;
  });
  await settle();
  assert.equal(h.result.data?.meta.roundId, 2, "old response must be ignored");
  assert.equal(h.result.loading, false);
  await h.unmount();
});

test("unmount cancels polling and ignores an in-flight response", async () => {
  const pending = deferred<Response>();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return pending.promise;
  }) as typeof fetch;

  const h = await mount({ initialMode: "auto" });
  assert.equal(calls, 1);
  await h.unmount();
  assert.equal(time.scheduler.pendingCount(), 0);

  await act(async () => {
    pending.resolve(response(dashboardFor(1)));
    await pending.promise;
  });
  await settle();
  assert.equal(h.result.data, null);
  assert.equal(calls, 1);
});
