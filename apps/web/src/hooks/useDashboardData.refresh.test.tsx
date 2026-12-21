// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime, DEFAULT_REQUEST_TIMEOUT_MS } from "@sub-rosa/time";

import { DASHBOARD_FIXTURE } from "../dashboard/fixture";
import type { DashboardData } from "../dashboard/types";
import { TimeProvider } from "../lib/time";
import { dataAgeMs, retryDelayMs, useDashboardData } from "./useDashboardData";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ENDPOINT = "https://dashboard.invalid/data";
const START_MS = Date.parse("2026-06-15T12:00:00.000Z");
const POLL_MS = 30_000;

interface PendingRequest {
  signal: AbortSignal;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

const realFetch = globalThis.fetch;
let time: ReturnType<typeof createFakeTime>;
let requests: PendingRequest[];
/** When false, the fake transport ignores aborts, like a late-arriving response. */
let honourAbort: boolean;

beforeEach(() => {
  time = createFakeTime(START_MS);
  requests = [];
  honourAbort = true;
  globalThis.fetch = ((_input: unknown, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init.signal!;
      requests.push({ signal, resolve, reject });
      signal.addEventListener("abort", () => {
        if (honourAbort) reject(signal.reason);
      });
    })) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function payload(roundId: number, fetchedAt = time.clock.toISOString()): DashboardData {
  return { ...DASHBOARD_FIXTURE, meta: { ...DASHBOARD_FIXTURE.meta, roundId, fetchedAt } };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Let response bodies, which span several macrotasks, finish inside act(). */
async function settle(change: () => void = () => {}) {
  await act(async () => {
    change();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  });
}
const respond = (index: number, response: Response) =>
  settle(() => requests[index]!.resolve(response));
const fail = (index: number) => settle(() => requests[index]!.reject(new Error("offline")));
const advance = (ms: number) => settle(() => time.scheduler.advance(ms));

async function mount(endpoint: string | undefined = ENDPOINT) {
  let result!: ReturnType<typeof useDashboardData>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    result = useDashboardData(endpoint);
    return null;
  }
  await settle(() => {
    renderer = create(
      <TimeProvider value={time}>
        <Harness />
      </TimeProvider>,
    );
  });
  return {
    get result() {
      return result;
    },
    unmount: () => settle(() => renderer.unmount()),
  };
}

test("first load publishes a validated snapshot, then polls at the normal cadence", async () => {
  const h = await mount();
  assert.equal(h.result.loading, true);
  assert.equal(Boolean(h.result.data), false);

  await respond(0, json(payload(1)));
  assert.equal(h.result.loading, false);
  assert.equal(h.result.data?.meta.roundId, 1);
  assert.equal(h.result.error, null);
  assert.equal(h.result.ageMs, 0);

  await advance(POLL_MS - 1);
  assert.equal(requests.length, 1);
  await advance(1);
  assert.equal(requests.length, 2);
  await h.unmount();
});

test("an initial failure is held as a blocking error until a retry succeeds", async () => {
  const h = await mount();
  await fail(0);
  assert.equal(Boolean(h.result.data), false);
  assert.match(h.result.error ?? "", /^Failed to fetch dashboard data: /);

  await advance(retryDelayMs(1));
  assert.equal(requests.length, 2);
  assert.equal(h.result.loading, true);
  assert.ok(h.result.error, "error does not flicker away while retrying");

  await respond(1, json(payload(1)));
  assert.equal(h.result.error, null);
  assert.equal(h.result.data?.meta.roundId, 1);
  await h.unmount();
});

const badResponses: [string, () => Response][] = [
  ["schema-invalid payload", () => json({ ...payload(2), round: { status: "Nope" } })],
  ["unparseable JSON", () => new Response("<html>gateway</html>")],
  ["HTTP error", () => json(payload(2), 503)],
];
for (const [name, badResponse] of badResponses) {
  test(`${name} keeps the previous snapshot and its age`, async () => {
    const h = await mount();
    await respond(0, json(payload(1)));
    const before = h.result.data;

    await advance(POLL_MS);
    await respond(1, badResponse());
    assert.equal(h.result.data, before);
    assert.ok(h.result.snapshot);
    assert.ok(h.result.error);
    assert.equal(h.result.ageMs, POLL_MS);

    await h.unmount();
    assert.equal(time.scheduler.pendingCount(), 0);
  });
}

test("an outage backs off to the cap, ages the snapshot, and recovers to the normal cadence", async () => {
  const h = await mount();
  await respond(0, json(payload(1)));
  await advance(POLL_MS);
  await fail(1);

  const delays = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000];
  for (const [i, delay] of delays.entries()) {
    const sent = requests.length;
    await advance(delay - 1);
    assert.equal(requests.length, sent, `retry ${i + 1} is not early`);
    await advance(1);
    assert.equal(requests.length, sent + 1, `retry ${i + 1} fires after ${delay}ms`);
    if (i < delays.length - 1) await fail(sent);
  }
  assert.equal(h.result.data?.meta.roundId, 1);
  assert.equal(h.result.stale, true);
  assert.ok(h.result.ageMs! > 5 * 60_000);

  await respond(requests.length - 1, json(payload(2)));
  assert.equal(h.result.data?.meta.roundId, 2);
  assert.equal(h.result.error, null);
  assert.equal(h.result.stale, false);
  assert.equal(h.result.ageMs, 0);

  const sent = requests.length;
  await advance(POLL_MS - 1);
  assert.equal(requests.length, sent);
  await advance(1);
  assert.equal(requests.length, sent + 1);

  await fail(sent);
  await advance(retryDelayMs(1));
  assert.equal(requests.length, sent + 2, "backoff restarts from the base delay");
  await h.unmount();
});

test("manual retry replaces the pending retry instead of adding a second one", async () => {
  const h = await mount();
  await respond(0, json(payload(1)));
  await advance(POLL_MS);
  await fail(1);

  await settle(() => h.result.refetch());
  assert.equal(requests.length, 3);
  await advance(retryDelayMs(1));
  assert.equal(requests.length, 3, "the superseded retry timer was cleared");

  await respond(2, json(payload(2)));
  assert.equal(h.result.data?.meta.roundId, 2);
  assert.equal(h.result.error, null);
  await h.unmount();
});

test("a superseded response arriving last is ignored", async () => {
  honourAbort = false;
  const h = await mount();
  await settle(() => h.result.refetch());
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.signal.aborted, true);

  await respond(1, json(payload(2)));
  await respond(0, json(payload(1)));
  assert.equal(h.result.data?.meta.roundId, 2);

  await advance(POLL_MS);
  assert.equal(requests.length, 3, "only one follow-up is scheduled");
  await h.unmount();
});

test("a superseded failure does not disturb the request that replaced it", async () => {
  honourAbort = false;
  const h = await mount();
  await settle(() => h.result.refetch());
  await fail(0);
  assert.equal(h.result.error, null);
  assert.equal(h.result.loading, true);
  await respond(1, json(payload(2)));
  assert.equal(h.result.data?.meta.roundId, 2);
  await h.unmount();
});

test("a hung request times out and is retried", async () => {
  const h = await mount();
  await advance(DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(h.result.loading, false);
  assert.ok(h.result.error);
  await advance(retryDelayMs(1));
  assert.equal(requests.length, 2);
  await h.unmount();
});

test("unmount with a retry pending clears it and disables refetch", async () => {
  const h = await mount();
  await respond(0, json(payload(1)));
  await advance(POLL_MS);
  await fail(1);

  await h.unmount();
  assert.equal(time.scheduler.pendingCount(), 0);
  h.result.refetch();
  await advance(10 * 60_000);
  assert.equal(requests.length, 2);
});

test("unmount aborts the in-flight request and leaves nothing scheduled", async () => {
  const h = await mount();
  await h.unmount();
  assert.equal(requests[0]!.signal.aborted, true);
  assert.equal(time.scheduler.pendingCount(), 0);
  assert.equal(Boolean(h.result.data), false);
});

test("fixture mode never touches the network", async () => {
  for (const endpoint of ["", "   "]) {
    const h = await mount(endpoint);
    assert.equal(h.result.data, DASHBOARD_FIXTURE);
    assert.equal(h.result.loading, false);
    await settle(() => h.result.refetch());
    await advance(10 * 60_000);
    assert.equal(requests.length, 0);
    await h.unmount();
  }
});

test("data age clamps clock skew and rejects unusable timestamps", () => {
  assert.equal(dataAgeMs("2026-06-15T11:59:00.000Z", START_MS), 60_000);
  assert.equal(dataAgeMs("2026-06-15T12:01:00.000Z", START_MS), 0);
  assert.equal(dataAgeMs("not-a-date", START_MS), null);
});
