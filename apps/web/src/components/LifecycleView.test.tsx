// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RoundStatus } from "@sub-rosa/sdk";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { DEMO_TRACE, type DemoTrace } from "../demo/trace";
import { LifecycleView } from "./LifecycleView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function render(status: RoundStatus): string {
  return renderToStaticMarkup(<LifecycleView status={status} />);
}

/** Extract data-step/data-status pairs from rendered HTML. */
function parseSteps(html: string): Array<{ step: string; status: string }> {
  const re = /data-step="([^"]+)"[^>]*data-status="([^"]+)"/g;
  const results: Array<{ step: string; status: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    results.push({ step: m[1], status: m[2] });
  }
  return results;
}

function isSettleDisabled(html: string): boolean {
  // Settle step has .disabled class and aria-disabled="true"
  return (
    html.includes('data-step="settle"') &&
    html.includes('aria-disabled="true"') &&
    /lifecycle-step[^"]*disabled[^"]*"[^>]*data-step="settle"/.test(html)
  );
}

// ---------------------------------------------------------------------------
// Acceptance criterion 1:
// Commit, reveal, and settle fixtures highlight only the matching step.
// ---------------------------------------------------------------------------

test("Open status: commit is active, reveal and settle are pending", () => {
  const html = render("Open");
  const steps = parseSteps(html);
  assert.equal(steps.length, 3, "must have 3 steps");
  assert.deepEqual(steps, [
    { step: "commit", status: "active" },
    { step: "reveal", status: "pending" },
    { step: "settle", status: "pending" },
  ]);
});

test("Revealing status: commit is done, reveal is active, settle is pending", () => {
  const html = render("Revealing");
  const steps = parseSteps(html);
  assert.deepEqual(steps, [
    { step: "commit", status: "done" },
    { step: "reveal", status: "active" },
    { step: "settle", status: "pending" },
  ]);
});

test("Cleared status: commit is done, reveal is active, settle is pending", () => {
  const html = render("Cleared");
  const steps = parseSteps(html);
  assert.deepEqual(steps, [
    { step: "commit", status: "done" },
    { step: "reveal", status: "active" },
    { step: "settle", status: "pending" },
  ]);
});

test("Settled status: all steps are done", () => {
  const html = render("Settled");
  const steps = parseSteps(html);
  assert.deepEqual(steps, [
    { step: "commit", status: "done" },
    { step: "reveal", status: "done" },
    { step: "settle", status: "active" },
  ]);
});

test("Voided status: treated as terminal — settle step is active", () => {
  const html = render("Voided");
  const steps = parseSteps(html);
  assert.deepEqual(steps, [
    { step: "commit", status: "done" },
    { step: "reveal", status: "done" },
    { step: "settle", status: "active" },
  ]);
});

// ---------------------------------------------------------------------------
// Acceptance criterion 2:
// Settle is disabled during commit and reveal phases.
// ---------------------------------------------------------------------------

test("Open status: settle step is disabled", () => {
  const html = render("Open");
  assert.ok(isSettleDisabled(html), "settle must be disabled when status is Open");
});

test("Revealing status: settle step is disabled", () => {
  const html = render("Revealing");
  assert.ok(isSettleDisabled(html), "settle must be disabled when status is Revealing");
});

test("Cleared status: settle step is disabled", () => {
  const html = render("Cleared");
  assert.ok(isSettleDisabled(html), "settle must be disabled when status is Cleared");
});

test("Settled status: settle step is NOT disabled", () => {
  const html = render("Settled");
  assert.doesNotMatch(
    html,
    /aria-disabled="true"/,
    "settle must not be disabled when status is Settled",
  );
});

test("Voided status: settle step is NOT disabled", () => {
  const html = render("Voided");
  assert.doesNotMatch(
    html,
    /aria-disabled="true"/,
    "settle must not be disabled when status is Voided",
  );
});

// ---------------------------------------------------------------------------
// Acceptance criterion 3:
// An unknown phase does not show settle as done; renders error state.
// ---------------------------------------------------------------------------

test("Unknown status: renders error panel, not lifecycle steps", () => {
  const html = render("Unknown");
  assert.ok(
    html.includes('data-testid="lifecycle-error"'),
    "must render error panel for Unknown",
  );
  assert.doesNotMatch(
    html,
    /data-step="settle"/,
    "must not render settle step for Unknown",
  );
  assert.doesNotMatch(
    html,
    /data-status="active"/,
    "must not show any active step for Unknown",
  );
});

test("NotFound status: renders error panel, not lifecycle steps", () => {
  const html = render("NotFound");
  assert.ok(
    html.includes('data-testid="lifecycle-error"'),
    "must render error panel for NotFound",
  );
  assert.doesNotMatch(
    html,
    /data-step="settle"/,
    "must not render settle step for NotFound",
  );
});

test("Unknown status: error message includes the status value", () => {
  const html = render("Unknown");
  assert.ok(html.includes(">Unknown<"), "error message must name the status");
});

test("NotFound status: error message includes the status value", () => {
  const html = render("NotFound");
  assert.ok(html.includes(">NotFound<"), "error message must name the status");
});

// ---------------------------------------------------------------------------
// Acceptance criterion 4:
// Tests render the view without a wallet (renderToStaticMarkup — no hooks).
// (The entire test file uses renderToStaticMarkup with no wallet/SDK imports.)
// ---------------------------------------------------------------------------

test("renders without a wallet or external hooks for every status", () => {
  const statuses: RoundStatus[] = [
    "Open",
    "Revealing",
    "Cleared",
    "Settled",
    "Voided",
    "Unknown",
    "NotFound",
  ];
  for (const s of statuses) {
    assert.doesNotThrow(
      () => render(s),
      `renderToStaticMarkup must not throw for status ${s}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Issue #709: recorded-trace replay, one phase at a time.
// ---------------------------------------------------------------------------


const REPLAY_PHASES = [
  "create_round",
  "commit",
  "wait_r",
  "open_reveal",
  "reveal_all",
  "clear",
  "settle",
] as const;

function renderReplay(phaseIndex: number, trace: DemoTrace = DEMO_TRACE): string {
  return renderToStaticMarkup(
    <LifecycleView status="Settled" replay={{ trace, healthy: true, phaseIndex }} />,
  );
}

/** Strip tags/attributes so assertions run over accessible text only. */
function accessibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&[^;]+;/g, " ")
    .replace(/\s+/g, " ");
}

test("replay: each phase is labelled recorded data with a phase indicator and controls", () => {
  REPLAY_PHASES.forEach((phase, index) => {
    const html = renderReplay(index);
    const text = accessibleText(html);
    assert.ok(html.includes(`data-phase="${phase}"`), phase);
    assert.match(text, /Recorded data · trace replay/, phase);
    assert.match(text, /not a live round/, phase);
    assert.ok(
      text.includes(`Phase ${index + 1} of ${REPLAY_PHASES.length}:`),
      `${phase} indicator`,
    );
    for (const label of ["Previous phase", "Next phase", "Restart replay"]) {
      assert.ok(html.includes(`aria-label="${label}"`), `${phase} ${label}`);
    }
    // Lifecycle progress follows the selected phase.
    const steps = parseSteps(html);
    assert.equal(steps.length, REPLAY_PHASES.length, phase);
    steps.forEach((step, stepIndex) => {
      assert.equal(step.step, REPLAY_PHASES[stepIndex]);
      assert.equal(
        step.status,
        stepIndex < index ? "done" : stepIndex === index ? "active" : "pending",
        `${phase} step ${step.step}`,
      );
    });
  });
});

test("replay: unrevealed and future data are absent from accessible text before reveal", () => {
  for (const phase of ["create_round", "commit", "wait_r", "open_reveal"] as const) {
    const text = accessibleText(renderReplay(REPLAY_PHASES.indexOf(phase)));
    assert.doesNotMatch(text, /700/, `${phase} must not show the winning amount`);
    assert.doesNotMatch(text, /459\.34/, `${phase} must not show the losing amount`);
    assert.doesNotMatch(text, /winner/i, `${phase} must not mention a winner`);
    assert.doesNotMatch(text, /operator received/i, phase);
    assert.doesNotMatch(text, /refunds/i, phase);
  }
  // Commitment shows the bidders, sealed.
  const commitText = accessibleText(renderReplay(REPLAY_PHASES.indexOf("commit")));
  assert.match(commitText, /agent-alpha/);
  assert.match(commitText, /agent-beta/);
  assert.match(commitText, /Sealed commitment/);
  // Before commitment there are no bidders at all.
  const createText = accessibleText(renderReplay(0));
  assert.match(createText, /No bidders have committed yet/);
  assert.doesNotMatch(createText, /agent-alpha/);
});

test("replay: reveal shows amounts without a winner; clear adds winner; settle adds settlement", () => {
  const revealText = accessibleText(renderReplay(REPLAY_PHASES.indexOf("reveal_all")));
  assert.match(revealText, /700\.00 USDC/);
  assert.match(revealText, /459\.34 USDC/);
  assert.doesNotMatch(revealText, /winner/i, "no winner before clear");
  assert.doesNotMatch(revealText, /operator received/i);

  const clearText = accessibleText(renderReplay(REPLAY_PHASES.indexOf("clear")));
  assert.match(clearText, /Winner agent-alpha/);
  assert.doesNotMatch(clearText, /operator received/i, "no settlement before settle");
  assert.doesNotMatch(clearText, /refunded/i);

  const settleText = accessibleText(renderReplay(REPLAY_PHASES.indexOf("settle")));
  assert.match(settleText, /Winner agent-alpha/);
  assert.match(settleText, /Operator received 700\.00 USDC/);
  assert.match(settleText, /Refunds 459\.34 USDC/);
  assert.match(settleText, /Refunded/);
});

test("replay: a failed trace check prevents replay and renders no trace data", () => {
  const broken = structuredClone(DEMO_TRACE) as unknown as {
    meta: { contractId?: string };
  };
  delete broken.meta.contractId;

  for (const replay of [
    { trace: broken as DemoTrace, healthy: true },
    { trace: DEMO_TRACE, healthy: false },
  ]) {
    const html = renderToStaticMarkup(
      <LifecycleView status="Settled" replay={replay} />,
    );
    const text = accessibleText(html);
    assert.ok(html.includes('data-testid="trace-replay-unavailable"'));
    assert.match(text, /Replay unavailable/);
    assert.doesNotMatch(html, /aria-label="Next phase"/, "no replay controls");
    assert.doesNotMatch(text, /700|459\.34|agent-alpha/, "no trace data leaks");
  }
});

test("status-only view is unchanged: no replay controls without a replay prop", () => {
  const html = render("Open");
  assert.doesNotMatch(html, /trace-replay/);
  assert.doesNotMatch(html, /aria-label="Next phase"/);
});

// Interactive stepping with react-test-renderer (no DOM needed).

function rendererText(renderer: ReactTestRenderer): string {
  const collect = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(collect).join(" ");
    if (node && typeof node === "object" && "children" in node) {
      return collect((node as { children: unknown }).children);
    }
    return "";
  };
  return collect(renderer.toJSON())
    .replace(/\s+/g, " ")
    .replace(/\s+([:,.])/g, "$1")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")");
}

test("replay controls: stepping back from settlement to commitment removes amounts and winner from the DOM", async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <LifecycleView
        status="Settled"
        replay={{ trace: DEMO_TRACE, healthy: true, initialPhaseIndex: 6 }}
      />,
    );
  });

  const button = (label: string) =>
    renderer.root.findByProps({ "aria-label": label });
  const click = async (label: string) => {
    await act(async () => {
      button(label).props.onClick();
    });
  };

  assert.match(rendererText(renderer), /Phase 7 of 7: Settle/);
  assert.match(rendererText(renderer), /Winner agent-alpha/);
  assert.equal(button("Next phase").props["aria-disabled"], true);
  assert.equal(button("Previous phase").props["aria-disabled"], false);

  // Settlement -> commitment: five steps back.
  for (let i = 0; i < 5; i += 1) await click("Previous phase");
  const commitmentText = rendererText(renderer);
  assert.match(commitmentText, /Phase 2 of 7: Agents commit/);
  assert.doesNotMatch(commitmentText, /700|459\.34/, "bid amounts removed");
  assert.doesNotMatch(commitmentText, /winner/i, "winner info removed");
  assert.match(commitmentText, /Sealed commitment/);

  // Forward again, then Restart returns to the first phase.
  await click("Next phase");
  assert.match(rendererText(renderer), /Phase 3 of 7/);
  await click("Restart replay");
  assert.match(rendererText(renderer), /Phase 1 of 7: Create round/);
  assert.equal(button("Previous phase").props["aria-disabled"], true);
  assert.equal(button("Restart replay").props["aria-disabled"], true);
  // Bounds are guarded: Previous at the first phase is a no-op.
  await click("Previous phase");
  assert.match(rendererText(renderer), /Phase 1 of 7/);

  await act(async () => renderer.unmount());
});

test("replay keyboard: arrow keys step, Home restarts, End jumps to the final phase", async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <LifecycleView
        status="Settled"
        replay={{ trace: DEMO_TRACE, healthy: true, initialPhaseIndex: 1 }}
      />,
    );
  });
  const section = () =>
    renderer.root.findByProps({ "data-testid": "trace-replay" });
  const press = async (key: string) => {
    let prevented = false;
    await act(async () => {
      section().props.onKeyDown({
        key,
        preventDefault: () => {
          prevented = true;
        },
      });
    });
    return prevented;
  };

  assert.match(rendererText(renderer), /Phase 2 of 7/);
  assert.equal(await press("ArrowRight"), true);
  assert.match(rendererText(renderer), /Phase 3 of 7/);
  assert.equal(await press("ArrowLeft"), true);
  assert.match(rendererText(renderer), /Phase 2 of 7/);
  assert.equal(await press("End"), true);
  assert.match(rendererText(renderer), /Phase 7 of 7: Settle/);
  assert.match(rendererText(renderer), /Winner agent-alpha/);
  assert.equal(await press("Home"), true);
  const homeText = rendererText(renderer);
  assert.match(homeText, /Phase 1 of 7/);
  assert.doesNotMatch(homeText, /700|459\.34|winner/i);
  // Unhandled keys are left alone.
  assert.equal(await press("Tab"), false);

  await act(async () => renderer.unmount());
});
