// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createReceiptEventIterator,
  ReceiptEventConflictError,
  RepeatedReceiptCursorError,
  type ReceiptEventPage,
} from "./receipt-events.js";

interface EventPayload {
  name: string;
  detail?: string;
}

function entry(id: string, ledger: number, name: string, detail?: string) {
  return { id, ledger, payload: { name, detail } satisfies EventPayload };
}

test("normalizes overlapping pages in stable order and skips identical repeats", async () => {
  const pages = new Map<string | null, ReceiptEventPage<EventPayload>>([
    [null, {
      events: [entry("event-b", 2, "commit"), entry("event-a", 1, "created")],
      nextCursor: "page-2",
      hasMore: true,
    }],
    ["page-2", {
      events: [entry("event-b", 2, "commit"), entry("event-c", 3, "reveal")],
      nextCursor: null,
      hasMore: false,
    }],
  ]);
  const iterator = createReceiptEventIterator(async (cursor) => pages.get(cursor)!);
  const events = [];
  for await (const event of iterator) events.push(event);

  assert.deepEqual(
    events.map((event) => event.payload.name),
    ["created", "commit", "reveal"],
  );
  assert.deepEqual(iterator.summary, {
    complete: true,
    stopReason: null,
    pagesRead: 2,
    eventsRead: 4,
    eventsYielded: 3,
    identicalDuplicates: 1,
  });
});

test("continues across empty pages and detects cursor cycles", async () => {
  const pages: Record<string, ReceiptEventPage<EventPayload>> = {
    start: { events: [], nextCursor: "empty", hasMore: true },
    empty: { events: [entry("event-a", 1, "created")], nextCursor: "start", hasMore: true },
  };
  const iterator = createReceiptEventIterator(
    async (cursor) => pages[cursor ?? "start"]!,
    { initialCursor: "start" },
  );
  await assert.rejects(
    async () => {
      for await (const _event of iterator) { /* consume pages */ }
    },
    RepeatedReceiptCursorError,
  );
});

test("rejects a repeated event ID with a conflicting payload", async () => {
  let call = 0;
  const iterator = createReceiptEventIterator(async () => {
    call++;
    return call === 1
      ? { events: [entry("same-id", 1, "commit")], nextCursor: "next", hasMore: true }
      : { events: [entry("same-id", 1, "reveal")], nextCursor: null, hasMore: false };
  });
  await assert.rejects(iterator.next(), ReceiptEventConflictError);
});

test("cancellation aborts the pending page fetch and reports incomplete results", async () => {
  const iterator = createReceiptEventIterator<EventPayload>(
    (_cursor, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  const pending = iterator.next();
  await Promise.resolve();
  iterator.cancel();
  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(iterator.summary.complete, false);
  assert.equal(iterator.summary.stopReason, "cancelled");
});

test("page limits return a summary instead of implying a complete result", async () => {
  const iterator = createReceiptEventIterator(
    async (cursor) => cursor === null
      ? { events: [entry("first", 1, "created")], nextCursor: "next", hasMore: true }
      : { events: [entry("second", 2, "commit")], nextCursor: null, hasMore: false },
    { maxPages: 1 },
  );
  const events = [];
  for await (const event of iterator) events.push(event);
  assert.equal(events.length, 1);
  assert.equal(iterator.summary.complete, false);
  assert.equal(iterator.summary.stopReason, "max-pages");
});

test("event and duplicate-tracking limits also report incomplete summaries", async () => {
  const fetchPage = async () => ({
    events: [
      entry("first", 1, "created"),
      entry("second", 2, "commit"),
    ],
    nextCursor: null,
    hasMore: false,
  });
  const eventLimited = createReceiptEventIterator(fetchPage, { maxEvents: 1 });
  for await (const _event of eventLimited) { /* consume available events */ }
  assert.equal(eventLimited.summary.stopReason, "max-events");
  assert.equal(eventLimited.summary.complete, false);

  const trackingLimited = createReceiptEventIterator(fetchPage, {
    maxEvents: 2,
    maxTrackedEvents: 1,
  });
  for await (const _event of trackingLimited) { /* consume available events */ }
  assert.equal(trackingLimited.summary.stopReason, "max-tracked-events");
  assert.equal(trackingLimited.summary.complete, false);
});
