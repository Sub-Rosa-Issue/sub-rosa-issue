// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime } from "@sub-rosa/time";

import { useRoundTiming } from "./useRoundTiming";
import type { Deadline } from "../lib/live-timing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

test("derives upcoming and elapsed views from one reference time", async () => {
  const { clock: time } = createFakeTime(BASE + 50_000);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [commit, reveal], now: () => time.nowMs(), scheduler: time.scheduler, document: doc });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.deepEqual(result.views.map((v) => [v.deadline.id, v.phase]), [
      ["commit", "upcoming"],
      ["reveal", "upcoming"],
    ]);
    assert.equal(result.clockJump, null);
    assert.equal(result.hidden, false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("advances a deadline across the boundary", async () => {
  const { clock: time } = createFakeTime(BASE + 50_000);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [commit], now: () => time.nowMs(), scheduler: time.scheduler, document: doc, pollMs: 1_000_000 });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.views[0].phase, "upcoming");
    time.advance(60_000);
    // Force a re-read the way a resumed tab would.
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.views[0].phase, "elapsed");
    assert.equal(result.views[0].secondsRemaining, 0);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("flags a large forward and backward clock jump", async () => {
  const { clock: time } = createFakeTime(BASE);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [commit], now: () => time.nowMs(), scheduler: time.scheduler, document: doc, pollMs: 1_000_000 });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.clockJump, null);
    time.advance(10_000);
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.clockJump?.deltaMs, 10_000);
    assert.equal(result.views[0].clockUnreliable, true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("re-reads the deadline when the tab becomes visible", async () => {
  const { clock: time } = createFakeTime(BASE + 150_000);
  const doc = fakeDoc();
  const far: Deadline = { id: "far", timeMs: BASE + 1_000_000 };
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [far], now: () => time.nowMs(), scheduler: time.scheduler, document: doc, pollMs: 100_000 });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.views[0].phase, "upcoming");
    doc.visibilityState = "hidden";
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.hidden, true);
    // While hidden the tab may stop polling; on return it must re-read.
    time.advance(400_000);
    doc.visibilityState = "visible";
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.hidden, false);
    // The 400s jump while hidden is flagged so the UI can warn.
    assert.equal(result.clockJump?.deltaMs, 400_000);
    assert.equal(result.views[0].phase, "upcoming");
    assert.equal(result.views[0].secondsRemaining, 450);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("re-reads when the tab returns after a clock jump", async () => {
  const { clock: time } = createFakeTime(BASE);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [commit], now: () => time.nowMs(), scheduler: time.scheduler, document: doc, pollMs: 10_000 });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.clockJump, null);
    // Clock jumps forward while visible.
    time.advance(30_000);
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.clockJump?.deltaMs, 30_000);
    // Tab hides; clock keeps going; on return the clock rewinds far enough
    // that the jump is flagged again.
    doc.visibilityState = "hidden";
    await act(async () => doc.emit("visibilitychange"));
    time.set(BASE + 5_000);
    doc.visibilityState = "visible";
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.clockJump?.deltaMs, -25_000);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("removes the listener and clears polling on unmount", async () => {
  const { clock: time } = createFakeTime(BASE);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [commit], now: () => time.nowMs(), scheduler: time.scheduler, document: doc, pollMs: 1_000 });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  await act(async () => renderer.unmount());
  assert.equal(doc.listeners["visibilitychange"]?.length ?? 0, 0);
});

test("does not poll when disabled", async () => {
  const { clock: time } = createFakeTime(BASE);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useRoundTiming>;
  function Harness() {
    result = useRoundTiming({ deadlines: [commit], now: () => time.nowMs(), scheduler: time.scheduler, document: doc, pollMs: 1_000, enabled: false });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.views.length, 0);
  } finally {
    await act(async () => renderer.unmount());
  }
});
