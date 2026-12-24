// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer, type ReactTestInstance } from "react-test-renderer";

import { buildDashboardSnapshot } from "../../dashboard/snapshot";
import { DASHBOARD_FIXTURE } from "../../dashboard/fixture";
import type { KeeperAction } from "../../dashboard/types";
import { KeeperActionTimeline } from "./KeeperActionTimeline";
import { KeeperStatusCard } from "./KeeperStatusCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const a = (timestamp: string, action: string, success: boolean, txHash?: string): KeeperAction => ({
  timestamp,
  action,
  success,
  ...(txHash === undefined ? {} : { txHash }),
});

const HISTORY: KeeperAction[] = [
  a("2026-06-01T10:05:00.000Z", "settle", true, "txsettleok0000000000"),
  a("2026-06-01T10:04:00.000Z", "settle", false, "txsettlefail000000000"),
  a("2026-06-01T10:03:00.000Z", "settle", false),
  a("2026-06-01T10:02:00.000Z", "clear", true, "txclear00000000000000"),
  a("2026-06-01T10:01:00.000Z", "reveal agent-alpha", false, "txrevealfail00000000"),
];

function mount(history: KeeperAction[], roundKey = "c:1") {
  const focused: number[] = [];
  let created = 0;
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<KeeperActionTimeline history={history} roundKey={roundKey} />, {
      createNodeMock: () => {
        const id = created++;
        return { focus: () => focused.push(id) };
      },
    });
  });
  return { renderer, focused };
}

const toggles = (r: ReactTestRenderer): ReactTestInstance[] =>
  r.root.findAll((n) => n.type === "button" && n.props.className === "keeper-timeline-toggle");
/** Rendered text with React's adjacent text nodes joined, as a reader sees it. */
function flatten(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatten).join("");
  return flatten((node as { children?: unknown }).children);
}
const text = (r: ReactTestRenderer) => flatten(r.toJSON());
const expandedOf = (r: ReactTestRenderer) => toggles(r).map((t) => t.props["aria-expanded"] as boolean);

function update(r: ReactTestRenderer, history: KeeperAction[], roundKey: string) {
  act(() => r.update(<KeeperActionTimeline history={history} roundKey={roundKey} />));
}

test("renders chronological groups with failure, retry and recovery", () => {
  const html = renderToStaticMarkup(<KeeperActionTimeline history={HISTORY} roundKey="c:1" />);
  assert.match(html, /Showing 3 of 3 action groups/);
  assert.match(html, /recovered after failure · 3 attempts · 2 failed attempts/);
  assert.match(html, /failed · 1 attempt/);
  // Collapsed by default: attempt details are not rendered yet.
  assert.doesNotMatch(html, /Attempt 1/);
  // Chronological order: the earliest group comes first.
  assert.ok(html.indexOf("reveal agent-alpha") < html.indexOf("clear"));
  assert.ok(html.indexOf("clear") < html.indexOf(">settle<"));
});

test("expanding shows every attempt, explicit missing hash and original failures", () => {
  const { renderer } = mount(HISTORY);
  const settle = toggles(renderer)[2]!;
  act(() => settle.props.onClick());

  const out = text(renderer);
  assert.deepEqual(expandedOf(renderer), [false, false, true]);
  assert.match(out, /Attempt 1/);
  assert.match(out, /Attempt 3/);
  assert.match(out, /no transaction hash recorded/);
  assert.match(out, /txsett/);
});

test("failures filter keeps the recovered group with its earlier failures; search narrows by name", () => {
  const { renderer } = mount(HISTORY);
  const checkbox = renderer.root.findByProps({ type: "checkbox" });
  act(() => checkbox.props.onChange({ target: { checked: true } }));
  assert.match(text(renderer), /Showing 2 of 3 action groups/);

  const buttons = toggles(renderer);
  assert.equal(buttons.length, 2);
  act(() => buttons[1]!.props.onClick());
  assert.match(text(renderer), /Attempt 3/, "the recovery stays next to the failures");

  const search = renderer.root.findByProps({ type: "search" });
  act(() => search.props.onChange({ target: { value: "reveal" } }));
  assert.match(text(renderer), /Showing 1 of 3 action groups/);
  act(() => search.props.onChange({ target: { value: "zzz" } }));
  assert.match(text(renderer), /No actions match/);
});

test("arrow keys, Home and End move focus between group headers", () => {
  const { renderer, focused } = mount(HISTORY);
  const buttons = toggles(renderer);
  let prevented = 0;
  const press = (index: number, key: string) =>
    act(() => buttons[index]!.props.onKeyDown({ key, preventDefault: () => (prevented += 1) }));

  press(0, "ArrowDown");
  press(2, "ArrowUp");
  press(1, "End");
  press(2, "Home");
  press(0, "x"); // ignored

  assert.equal(focused.length, 4);
  assert.equal(prevented, 4);
  assert.deepEqual(focused.slice(-2), [2, 0]);
});

test("an appended attempt keeps the expanded group open", () => {
  const { renderer } = mount(HISTORY);
  act(() => toggles(renderer)[2]!.props.onClick());
  assert.deepEqual(expandedOf(renderer), [false, false, true]);

  const appended = [a("2026-06-01T10:06:00.000Z", "settle", true, "txappended00000000"), ...HISTORY];
  update(renderer, appended, "c:1");

  assert.deepEqual(expandedOf(renderer), [false, false, true]);
  assert.match(text(renderer), /Attempt 4/);
});

test("switching to another round with the same action names collapses everything", () => {
  const { renderer } = mount(HISTORY, "c:1");
  act(() => toggles(renderer)[2]!.props.onClick());
  assert.deepEqual(expandedOf(renderer), [false, false, true]);

  update(renderer, HISTORY, "c:2");
  assert.deepEqual(expandedOf(renderer), [false, false, false]);
  // Returning does not resurrect the discarded expansion.
  update(renderer, HISTORY, "c:1");
  assert.deepEqual(expandedOf(renderer), [false, false, false]);
});

test("identical timestamps and a missing hash are called out explicitly", () => {
  const same = "2026-06-01T10:00:00.000Z";
  const { renderer } = mount([a(same, "clear", true, "txtwo000000000000000"), a(same, "clear", false)]);
  act(() => toggles(renderer)[0]!.props.onClick());
  const out = text(renderer);
  assert.match(out, /same timestamp as the previous attempt/);
  assert.match(out, /no transaction hash recorded/);
});

test("renders nothing for an empty history", () => {
  assert.equal(renderToStaticMarkup(<KeeperActionTimeline history={[]} roundKey="c:1" />), "");
});

test("the keeper card shows the timeline for the active round", () => {
  const snapshot = buildDashboardSnapshot(DASHBOARD_FIXTURE, true, false);
  const html = renderToStaticMarkup(<KeeperStatusCard data={DASHBOARD_FIXTURE} snapshot={snapshot} />);
  assert.match(html, /Action Timeline/);
  assert.match(html, /Search keeper actions/);
});
