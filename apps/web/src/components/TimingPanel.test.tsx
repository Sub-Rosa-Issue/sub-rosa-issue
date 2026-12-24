// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime } from "@sub-rosa/time";

import { TimingPanel } from "./TimingPanel";
import type { Deadline } from "../lib/live-timing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let fakeTime = createFakeTime(0);
mock.module(new URL("../lib/time.tsx", import.meta.url).href, {
  namedExports: { useTime: () => fakeTime },
});

interface FakeDoc {
  visibilityState: string;
  listeners: Record<string, Array<() => void>>;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  emit(type: string): void;
}

function fakeDoc(visibilityState = "visible"): FakeDoc {
  const listeners: Record<string, Array<() => void>> = {};
  return {
    visibilityState,
    listeners,
    addEventListener(type, listener) {
      (listeners[type] ??= []).push(listener);
    },
    removeEventListener(type, listener) {
      listeners[type] = (listeners[type] ?? []).filter((l) => l !== listener);
    },
    emit(type) {
      for (const listener of [...(listeners[type] ?? [])]) listener();
    },
  };
}

const BASE = 1_700_000_000_000;
const commit: Deadline = { id: "commit", timeMs: BASE + 100_000 };
const reveal: Deadline = { id: "reveal", timeMs: BASE + 200_000 };

function setup(opts: { now: number; doc: FakeDoc; deadlines: readonly Deadline[]; onRefresh?: () => void }) {
  fakeTime = createFakeTime(opts.now);
  let renderer!: ReactTestRenderer;
  function Wrapper() {
    return createElement(TimingPanel, {
      deadlines: opts.deadlines,
      onRefresh: opts.onRefresh,
      pollMs: 1_000_000,
      now: () => opts.now,
      document: opts.doc as unknown as Document,
    });
  }
  act(() => {
    renderer = create(createElement(Wrapper));
  });
  return {
    renderer,
    get panel() {
      return renderer.root.findByType("section");
    },
    unmount: () => act(() => renderer.unmount()),
  };
}

test("shows upcoming and elapsed phases for deadlines", () => {
  const doc = fakeDoc();
  const h = setup({ now: BASE + 50_000, doc, deadlines: [commit, reveal] });
  try {
    const items = h.panel.findAllByType("li");
    assert.equal(items.length, 2);
    assert.equal(items[0].props["data-phase"], "upcoming");
    assert.equal(items[1].props["data-phase"], "upcoming");
    assert.ok(h.panel.findAllByType("button").some((b) => b.props.children === "Refresh"));
  } finally {
    h.unmount();
  }
});

test("shows elapsed once the deadline passes", () => {
  const doc = fakeDoc();
  const h = setup({ now: BASE + 150_000, doc, deadlines: [commit, reveal] });
  try {
    const items = h.panel.findAllByType("li");
    assert.equal(items[0].props["data-phase"], "elapsed");
    assert.equal(items[1].props["data-phase"], "upcoming");
  } finally {
    h.unmount();
  }
});

test("shows a clock jump warning when the clock jumps on re-read", () => {
  const doc = fakeDoc();
  let now = BASE + 10_000;
  let renderer!: ReactTestRenderer;
  function Wrapper() {
    return createElement(TimingPanel, {
      deadlines: [commit],
      pollMs: 1_000_000,
      now: () => now,
      document: doc as unknown as Document,
    });
  }
  const json = () => JSON.stringify(renderer.toJSON());
  act(() => {
    renderer = create(createElement(Wrapper));
  });
  try {
    assert.ok(!json().includes("timing-warning"));
    // Jump the clock well past the threshold, re-render so the panel sees the
    // new clock, then force a re-read via a visibility event.
    now = BASE + 10_000 + 60_000;
    act(() => renderer.update(createElement(Wrapper)));
    act(() => doc.emit("visibilitychange"));
    assert.ok(json().includes("timing-warning"));
  } finally {
    act(() => renderer.unmount());
  }
});
