// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createFakeTime } from "@sub-rosa/time";

import { useDrandCountdown } from "./useDrandCountdown";
import { QUICKNET_GENESIS } from "../lib/countdown";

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

test("counts down and flags a large clock jump", async () => {
  const { clock } = createFakeTime(QUICKNET_GENESIS - 10);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useDrandCountdown>;
  function Harness() {
    result = useDrandCountdown(10, 1_000_000, { now: () => clock.nowMs(), document: doc });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.published, false);
    assert.ok(result.secondsRemaining > 0);
    clock.advance(10_000);
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.clockJump?.deltaMs, 10_000);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("re-reads the countdown when the tab becomes visible again", async () => {
  const { clock } = createFakeTime(QUICKNET_GENESIS - 100);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useDrandCountdown>;
  function Harness() {
    result = useDrandCountdown(10, 1_000_000, { now: () => clock.nowMs(), document: doc });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.published, false);
    doc.visibilityState = "hidden";
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.hidden, true);
    doc.visibilityState = "visible";
    await act(async () => doc.emit("visibilitychange"));
    assert.equal(result.hidden, false);
    // Re-read after returning keeps the same, still-running countdown.
    assert.equal(result.published, false);
    assert.ok(result.secondsRemaining > 0);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("reports published once the round time has passed", async () => {
  const { clock } = createFakeTime(QUICKNET_GENESIS + 40);
  const doc = fakeDoc();
  let result!: ReturnType<typeof useDrandCountdown>;
  function Harness() {
    result = useDrandCountdown(10, 1_000_000, { now: () => clock.nowMs(), document: doc });
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    assert.equal(result.published, true);
    assert.equal(result.secondsRemaining, 0);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("removes the visibility listener on unmount", async () => {
  const { clock } = createFakeTime(QUICKNET_GENESIS - 10);
  const doc = fakeDoc();
  function Harness() {
    result = useDrandCountdown(10, 1_000_000, { now: () => clock.nowMs(), document: doc });
    return null;
  }
  let result!: ReturnType<typeof useDrandCountdown>;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  await act(async () => renderer.unmount());
  assert.equal(doc.listeners["visibilitychange"]?.length ?? 0, 0);
});
