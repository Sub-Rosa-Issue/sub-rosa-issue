// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { test } from "node:test";

import {
  copyShareablePhaseUrl,
  defaultLifecyclePhase,
  resolveLifecyclePhase,
  type LifecyclePhase,
} from "./trace.js";
import { useDemoPhaseNavigation } from "./useDemoPhaseNavigation.js";

const trace = {
  lifecycle: [
    { phase: "create_round", status: "done" },
    { phase: "commit", status: "active" },
    { phase: "wait_r", status: "pending" },
  ],
};

function installBrowser(initialHref: string) {
  let current = new URL(initialHref);
  const entries = [current.toString()];
  let index = 0;
  const listeners = new Set<EventListener>();
  const browser = {
    get location() {
      return {
        href: current.toString(),
        origin: current.origin,
        pathname: current.pathname,
        search: current.search,
        hash: current.hash,
      };
    },
    history: {
      state: null,
      pushState(_state: unknown, _title: string, href: string) {
        current = new URL(href, current);
        entries.splice(index + 1);
        entries.push(current.toString());
        index += 1;
      },
      replaceState(_state: unknown, _title: string, href: string) {
        current = new URL(href, current);
        entries[index] = current.toString();
      },
      back() {
        if (index === 0) return;
        index -= 1;
        current = new URL(entries[index]!);
        for (const listener of listeners) listener(new Event("popstate"));
      },
      forward() {
        if (index >= entries.length - 1) return;
        index += 1;
        current = new URL(entries[index]!);
        for (const listener of listeners) listener(new Event("popstate"));
      },
    },
    addEventListener(_type: string, listener: EventListener) {
      listeners.add(listener);
    },
    removeEventListener(_type: string, listener: EventListener) {
      listeners.delete(listener);
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: browser,
  });
  return {
    browser,
    restore() {
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
    },
  };
}

function Probe({
  enabled,
  onRender,
}: {
  enabled: boolean;
  onRender: (state: {
    phase: LifecyclePhase | null;
    fromUrl: boolean;
    selectPhase: (phase: LifecyclePhase) => void;
  }) => void;
}) {
  const state = useDemoPhaseNavigation(trace, enabled);
  onRender(state);
  return createElement("output", null, state.phase ?? "unavailable");
}

function renderProbe(enabled = true) {
  let latest!: {
    phase: LifecyclePhase | null;
    fromUrl: boolean;
    selectPhase: (phase: LifecyclePhase) => void;
  };
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      createElement(Probe, { enabled, onRender: (state) => (latest = state) }),
    );
  });
  return { renderer, get state() { return latest; } };
}

test("direct phase entry resolves against the trace and invalid values fall back safely", () => {
  const browser = installBrowser("https://example.test/demo?phase=not-a-phase&keep=yes");
  try {
    const probe = renderProbe();
    assert.equal(probe.state.phase, "commit");
    assert.equal(probe.state.fromUrl, false);
    assert.equal(browser.browser.location.search, "?keep=yes");
    assert.equal(resolveLifecyclePhase(trace, "missing"), null);
    assert.equal(defaultLifecyclePhase(trace), "commit");
    act(() => probe.renderer.unmount());
  } finally {
    browser.restore();
  }
});

test("phase selection and browser back/forward keep unrelated URL parameters", () => {
  const browser = installBrowser(
    "https://example.test/demo?phase=commit&campaign=public#timeline",
  );
  try {
    const probe = renderProbe();
    assert.equal(probe.state.phase, "commit");
    act(() => probe.state.selectPhase("wait_r"));
    assert.equal(probe.state.phase, "wait_r");
    assert.equal(browser.browser.location.search, "?phase=wait_r&campaign=public");

    act(() => browser.browser.history.back());
    assert.equal(probe.state.phase, "commit");
    act(() => browser.browser.history.forward());
    assert.equal(probe.state.phase, "wait_r");
    assert.equal(browser.browser.location.hash, "#timeline");
    act(() => probe.renderer.unmount());
  } finally {
    browser.restore();
  }
});

test("an unavailable trace removes an unresolvable phase from the URL", () => {
  const browser = installBrowser("https://example.test/demo?phase=commit&keep=yes");
  try {
    const probe = renderProbe(false);
    assert.equal(probe.state.phase, null);
    assert.equal(probe.state.fromUrl, false);
    assert.equal(browser.browser.location.search, "?keep=yes");
    act(() => probe.renderer.unmount());
  } finally {
    browser.restore();
  }
});

test("shareable links contain only the public route and phase; copy failure is reported", async () => {
  const url = "https://example.test/demo?phase=old&access_token=private#section";
  let copied = "";
  const ok = await copyShareablePhaseUrl(url, "settle", {
    writeText: async (value) => {
      copied = value;
    },
  });
  assert.equal(ok, true);
  assert.equal(copied, "https://example.test/demo?phase=settle");

  const failed = await copyShareablePhaseUrl("https://example.test/demo", "commit", {
    writeText: async () => {
      throw new Error("clipboard permission denied");
    },
  });
  assert.equal(failed, false);
});
