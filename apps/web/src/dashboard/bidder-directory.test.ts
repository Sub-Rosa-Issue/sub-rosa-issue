// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { test } from "node:test";
import { DASHBOARD_FIXTURE } from "./fixture";
import {
  filterBidderDirectory,
  moveBidderSelection,
  paginateBidderDirectory,
  projectBidderDirectory,
  reconcileSelectedBidder,
  selectedBidderForRound,
} from "./bidder-directory";
import type { DashboardData } from "./types";

function dataFor(status: DashboardData["round"]["status"]): DashboardData {
  const data = structuredClone(DASHBOARD_FIXTURE);
  data.round.status = status;
  data.bidders = [
    {
      address: "GSECOND",
      label: "Same label",
      committed: true,
      revealed: true,
      valid: false,
      settled: true,
      escrowUsdc: 10,
      bidUsdc: 7,
    },
    {
      address: "GFIRST",
      label: "Same label",
      committed: true,
      revealed: false,
      valid: null,
      settled: false,
      escrowUsdc: 20,
      bidUsdc: null,
    },
  ];
  return data;
}

test("sort ties have stable address ordering", () => {
  const entries = projectBidderDirectory(dataFor("Settled"));
  assert.deepEqual(entries.map((entry) => entry.address), ["GFIRST", "GSECOND"]);
});

test("phase projection and search never expose unrevealed values", () => {
  const open = projectBidderDirectory(dataFor("Open"));
  assert.ok(open.every((entry) => entry.bidUsdc === null && entry.valid === null));
  assert.equal(filterBidderDirectory(open, "7").length, 0);

  const revealing = projectBidderDirectory(dataFor("Revealing"));
  assert.equal(revealing.find((entry) => entry.address === "GSECOND")?.bidUsdc, 7);
  assert.equal(revealing.find((entry) => entry.address === "GSECOND")?.valid, null);
  assert.equal(revealing.find((entry) => entry.address === "GFIRST")?.bidUsdc, null);

  const cleared = projectBidderDirectory(dataFor("Cleared"));
  assert.equal(cleared.find((entry) => entry.address === "GSECOND")?.valid, false);
});

test("projection does not carry unknown source properties into directory results", () => {
  const data = dataFor("Open");
  data.bidders = [{
    ...data.bidders[0]!,
    hiddenValue: "must-not-be-searchable",
  } as typeof data.bidders[number]];
  const projected = projectBidderDirectory(data);
  assert.equal("hiddenValue" in projected[0]!, false);
  assert.equal(filterBidderDirectory(projected, "must-not-be-searchable").length, 0);
});

test("pagination clamps to available pages and selection clears when removed", () => {
  const entries = projectBidderDirectory(dataFor("Settled"));
  assert.equal(paginateBidderDirectory(entries, 100, 1).page, 1);
  assert.equal(reconcileSelectedBidder("GSECOND", entries), "GSECOND");
  assert.equal(reconcileSelectedBidder("GSECOND", entries.slice(0, 1)), null);
  assert.equal(
    selectedBidderForRound(2, { roundId: 1, address: "GSECOND" }, entries),
    null,
  );
  assert.equal(
    selectedBidderForRound(1, { roundId: 1, address: "GSECOND" }, entries),
    "GSECOND",
  );
});

test("keyboard selection advances in stable order and identifies its page", () => {
  const entries = Array.from({ length: 12 }, (_, index) => ({
    ...projectBidderDirectory(dataFor("Settled"))[0]!,
    address: `BIDDER-${String(index).padStart(2, "0")}`,
    label: `Bidder ${index}`,
  }));
  assert.deepEqual(
    moveBidderSelection(entries, "BIDDER-09", "next"),
    { address: "BIDDER-10", page: 1 },
  );
  assert.deepEqual(
    moveBidderSelection(entries, null, "last"),
    { address: "BIDDER-11", page: 1 },
  );
});
