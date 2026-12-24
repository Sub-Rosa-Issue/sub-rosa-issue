// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DASHBOARD_FIXTURE } from "../../dashboard/fixture";
import type { DashboardData } from "../../dashboard/types";
import { BidderProgressCard } from "./BidderProgressCard";

test("open-round directory hides unrevealed values, validity, and winner state", () => {
  const data = structuredClone(DASHBOARD_FIXTURE) as DashboardData;
  const address = "GUNREVEALED";
  data.round.status = "Open";
  data.round.winner = address;
  data.bidders = [{
    address,
    label: "Public participant",
    committed: true,
    revealed: true,
    valid: false,
    settled: false,
    escrowUsdc: 10,
    bidUsdc: 777.73,
  }];

  const markup = renderToStaticMarkup(<BidderProgressCard data={data} />);
  assert.match(markup, /Public participant/);
  assert.match(markup, /Search bidders/);
  assert.doesNotMatch(markup, /777\.73|Invalid|winner-row/);
});
