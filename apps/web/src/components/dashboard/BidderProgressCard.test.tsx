// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  diffBidderParticipation,
  type BidderParticipationChanges,
} from "../../dashboard/bidder-changes";
import { DASHBOARD_FIXTURE } from "../../dashboard/fixture";
import type { BidderProgress, DashboardData } from "../../dashboard/types";
import { BidderProgressCard, BidderProgressCardView } from "./BidderProgressCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function bidder(
  address: string,
  label: string,
  overrides: Partial<Omit<BidderProgress, "address" | "label">> = {},
): BidderProgress {
  return {
    address,
    label,
    committed: false,
    revealed: false,
    valid: null,
    settled: false,
    escrowUsdc: 100,
    bidUsdc: null,
    ...overrides,
  };
}

function snapshot(bidders: BidderProgress[]): DashboardData {
  return {
    ...DASHBOARD_FIXTURE,
    meta: { ...DASHBOARD_FIXTURE.meta, roundId: 7 },
    round: { ...DASHBOARD_FIXTURE.round, status: "Revealing", winner: null },
    bidders,
  };
}

function renderMarkup(data: DashboardData, changes: BidderParticipationChanges | null): string {
  return renderToStaticMarkup(
    createElement(BidderProgressCardView, { data, changes }),
  );
}

async function mount(
  data: DashboardData,
  changes: BidderParticipationChanges | null,
): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(BidderProgressCardView, { data, changes }));
  });
  return renderer;
}

function addresses(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAll((node) => node.type === "code" && node.props.className === "dashboard-bidder-address")
    .map((node) => String(node.props.children));
}

function renderedText(renderer: ReactTestRenderer): string {
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (!node || typeof node !== "object") return;
    const children = (node as { children?: unknown[] }).children ?? [];
    for (const child of children) walk(child);
  };
  walk(renderer.toJSON());
  return parts.join("");
}

test("without a comparison baseline the card renders every bidder as before", () => {
  const data = snapshot([
    bidder("GA", "alpha", { committed: true }),
    bidder("GB", "beta", { committed: true }),
  ]);

  const html = renderMarkup(data, null);

  assert.match(html, /Bidder Progress/);
  assert.match(html, /alpha/);
  assert.match(html, /beta/);
  assert.doesNotMatch(html, /Changed only/);
  assert.doesNotMatch(html, /dashboard-bidder-change-badge/);
});

test("newly completed milestones are highlighted with counts", () => {
  const previous = snapshot([
    bidder("GA", "alpha", { committed: true }),
    bidder("GB", "beta", { committed: true }),
  ]);
  const current = snapshot([
    bidder("GA", "alpha", { committed: true }),
    bidder("GB", "beta", { committed: true, revealed: true }),
    bidder("GC", "gamma", { committed: true }),
  ]);
  const changes = diffBidderParticipation(previous, current);

  const html = renderMarkup(current, changes);

  assert.match(html, /Committed \+1/);
  assert.match(html, /Revealed \+1/);
  assert.match(html, /Settled \+0/);
  assert.match(html, /Changed only \(2\)/);
  assert.match(html, /bidder-changed/);
  assert.match(html, /\+ Revealed/);
  assert.match(html, /\+ Committed/);
  assert.match(html, /New bidder/);
});

test("changed-only filtering shows exactly the changed bidders", async () => {
  const previous = snapshot([
    bidder("GA", "alpha", { committed: true }),
    bidder("GB", "beta", { committed: true }),
    bidder("GC", "gamma", { committed: true }),
  ]);
  const current = snapshot([
    bidder("GA", "alpha", { committed: true }),
    bidder("GB", "beta", { committed: true, revealed: true }),
    bidder("GC", "gamma", { committed: true, settled: true }),
  ]);
  const changes = diffBidderParticipation(previous, current);
  assert.ok(changes);

  const renderer = await mount(current, changes);
  assert.equal(addresses(renderer).length, 3);

  const filter = renderer.root.findByProps({ className: "dashboard-bidder-filter" });
  assert.equal(filter.props["aria-pressed"], false);
  assert.equal(filter.props.children.join(""), "Changed only (2)");

  await act(async () => {
    filter.props.onClick();
  });

  assert.equal(addresses(renderer).length, 2);
  assert.equal(
    renderer.root.findByProps({ className: "dashboard-bidder-filter" }).props["aria-pressed"],
    true,
  );
  assert.doesNotMatch(renderedText(renderer), /alpha/);
  assert.match(renderedText(renderer), /beta/);
  assert.match(renderedText(renderer), /gamma/);

  await act(async () => {
    renderer.root.findByProps({ className: "dashboard-bidder-filter" }).props.onClick();
  });
  assert.equal(addresses(renderer).length, 3);
});

test("a changed-only filter with no changes is disabled and shows zero", async () => {
  const data = snapshot([bidder("GA", "alpha", { committed: true })]);
  const changes = diffBidderParticipation(data, data);
  assert.ok(changes);

  const renderer = await mount(data, changes);
  const filter = renderer.root.findByProps({ className: "dashboard-bidder-filter" });

  assert.equal(filter.props.disabled, true);
  assert.equal(filter.props.children.join(""), "Changed only (0)");
  assert.equal(addresses(renderer).length, 1);
});

test("sealed bid values never appear in rendered or accessible text", async () => {
  const sealedValue = 987654.32;
  const previous = snapshot([bidder("GA", "alpha")]);
  const current = snapshot([
    bidder("GA", "alpha", {
      committed: true,
      revealed: false,
      escrowUsdc: 100,
      bidUsdc: sealedValue,
    }),
  ]);
  const changes = diffBidderParticipation(previous, current);

  const html = renderMarkup(current, changes);
  assert.doesNotMatch(html, /987654/);
  assert.doesNotMatch(html, /987,654/);
  assert.doesNotMatch(html, /987654\.32/);

  const renderer = await mount(current, changes);
  const accessibleText = renderedText(renderer);
  assert.doesNotMatch(accessibleText, /987654/);
  assert.doesNotMatch(accessibleText, /987,654/);
  assert.match(accessibleText, /\+ Committed/);
});

test("revealed bids keep their existing value rendering", () => {
  const data = snapshot([
    bidder("GA", "alpha", { committed: true, revealed: true, bidUsdc: 700 }),
  ]);

  const html = renderMarkup(data, null);

  assert.match(html, /700\.00 USDC/);
});

test("the card compares consecutive snapshots through the refresh hook", async () => {
  const previous = snapshot([bidder("GA", "alpha", { committed: true })]);
  const current = snapshot([
    bidder("GA", "alpha", { committed: true }),
    bidder("GB", "beta", { committed: true }),
  ]);

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(BidderProgressCard, { data: previous }));
  });
  assert.doesNotMatch(renderedText(renderer), /Changed only/);

  await act(async () => {
    renderer.update(createElement(BidderProgressCard, { data: current }));
  });

  assert.match(renderedText(renderer), /Changed only \(1\)/);
  assert.match(renderedText(renderer), /New bidder/);
});
