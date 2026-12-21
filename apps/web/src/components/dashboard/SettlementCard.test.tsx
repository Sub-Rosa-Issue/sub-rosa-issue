// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DASHBOARD_FIXTURE } from "../../dashboard/fixture";
import type { DashboardData, RoundStatus } from "../../dashboard/types";
import { SettlementCard } from "./SettlementCard";

function render(round: Partial<DashboardData["round"]>, settlement = DASHBOARD_FIXTURE.settlement) {
  return renderToStaticMarkup(<SettlementCard data={{
    ...DASHBOARD_FIXTURE, round: { ...DASHBOARD_FIXTURE.round, ...round }, settlement,
  }} />);
}

for (const status of ["Open", "Revealing", "Cleared"] satisfies RoundStatus[]) {
  test(`${status} hides settlement output`, () => assert.equal(render({ status }), ""));
}

test("voided rounds explain refunds without winner details", () => {
  const html = render({ status: "Voided" });
  assert.match(html, />Voided</);
  assert.match(html, /Refund figures reflect the dashboard snapshot only/);
  assert.doesNotMatch(html, /has been refunded/);
  assert.doesNotMatch(html, /dashboard-winner-section|Winning Bid/);
});

test("settled rounds show the winner and formatted winning bid", () => {
  const html = render({ status: "Settled", winner: "GTESTWINNER", winningBid: 1234.5 });
  assert.match(html, /GTESTWINNER/);
  assert.match(html, /Winning Bid/);
  assert.match(html, /1,234.50 USDC/);
});

test("a null winner omits winner and bid details", () => {
  assert.doesNotMatch(render({ winner: null, winningBid: null }), /dashboard-winner-section|Winning Bid/);
});

test("a null bid preserves the winner without a bid label", () => {
  const html = render({ winner: "GTESTWINNER", winningBid: null });
  assert.match(html, /GTESTWINNER/);
  assert.doesNotMatch(html, /Winning Bid/);
});

test("a zero winning bid is displayed", () => {
  assert.match(render({ winner: "GTESTWINNER", winningBid: 0 }), /0.00 USDC/);
});

test("missing settlement statistics are omitted", () => {
  assert.doesNotMatch(render({}, null), /dashboard-settlement-stats|dashboard-settlement-note/);
});

test("balanced settlement shows accessible breakdown and dashboard disclaimer", () => {
  const html = render({ status: "Settled" });
  assert.match(html, /role="region"/);
  assert.match(html, /aria-label="Settlement breakdown for round 1"/);
  assert.match(html, /aria-describedby="settlement-disclaimer-1"/);
  assert.match(html, /Balanced in snapshot/);
  assert.match(html, /1,159\.34 USDC \(11593400000 stroops\)/);
  assert.match(html, /0\.00 USDC \(0 stroops\)/);
  assert.match(html, /not on-chain verification/);
});

test("one-unit (1 stroop) gap is surfaced as unexplained difference", () => {
  const html = render(
    { status: "Settled" },
    {
      operatorReceivedUsdc: 700,
      refundsUsdc: 459.3399999,
      contractBalance: 0,
      note: "gap fixture",
    },
  );
  assert.match(html, /Unexplained difference/);
  assert.match(html, /0\.0000001 USDC \(1 stroops\)/);
  assert.match(html, /not on-chain verification/);
});

test("incomplete snapshot surfaces missing inputs with accessible status role", () => {
  const html = render({}, null);
  assert.match(html, /Incomplete snapshot/);
  assert.match(html, /role="status"/);
  assert.match(html, /Missing or invalid snapshot inputs: settlement\./);
});

test("round switch clears previous round outcome details and hides sealed values", () => {
  const settledHtml = renderToStaticMarkup(
    <SettlementCard
      data={{
        ...DASHBOARD_FIXTURE,
        meta: { ...DASHBOARD_FIXTURE.meta, roundId: 10 },
        round: { ...DASHBOARD_FIXTURE.round, status: "Settled", winner: "GROUND10WINNER" },
      }}
    />,
  );
  assert.match(settledHtml, /data-round-id="10"/);
  assert.match(settledHtml, /GROUND10WINNER/);

  const switchedToOpen = renderToStaticMarkup(
    <SettlementCard
      data={{
        ...DASHBOARD_FIXTURE,
        meta: { ...DASHBOARD_FIXTURE.meta, roundId: 11 },
        round: { ...DASHBOARD_FIXTURE.round, status: "Open", winner: null, winningBid: null },
        bidders: [
          {
            address: "GSEALED",
            committed: true,
            revealed: false,
            valid: null,
            settled: false,
            escrowUsdc: 999,
            bidUsdc: 888.77,
          },
        ],
      }}
    />,
  );
  assert.equal(switchedToOpen, "");

  const switchedToVoided = renderToStaticMarkup(
    <SettlementCard
      data={{
        ...DASHBOARD_FIXTURE,
        meta: { ...DASHBOARD_FIXTURE.meta, roundId: 12 },
        round: { ...DASHBOARD_FIXTURE.round, status: "Voided", winner: null, winningBid: null },
        bidders: [
          {
            address: "GSEALED12",
            committed: true,
            revealed: false,
            valid: null,
            settled: false,
            escrowUsdc: 500,
            bidUsdc: 444.33,
          },
        ],
        settlement: {
          operatorReceivedUsdc: 0,
          refundsUsdc: 500,
          contractBalance: 0,
          note: "",
        },
      }}
    />,
  );
  assert.match(switchedToVoided, /data-round-id="12"/);
  assert.match(switchedToVoided, /Balanced in snapshot/);
  assert.doesNotMatch(switchedToVoided, /GROUND10WINNER|444\.33|888\.77|GSEALED12/);
});

test("a void without settlement data does not claim that refunds completed", () => {
  const html = render({ status: "Voided" }, null);
  assert.match(html, /Incomplete/i);
  assert.doesNotMatch(html, /has been refunded|Balanced in snapshot/);
});
