// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseDeadlineCliArgs } from "./run.js";
import {
  buildDeadlineForecast,
  compareRoundIdsExact,
  DEADLINE_IMMINENT_SECONDS,
  DEADLINE_SOON_SECONDS,
  DEFAULT_DEADLINE_LOOKAHEAD_SECONDS,
  formatDeadlineForecast,
  formatDeadlineForecastJson,
  type KeeperStatusResponse,
  type RoundStatusView,
} from "./status.js";

const NOW = 1_700_000_000;
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

function round(
  roundId: string,
  overrides: Partial<Omit<RoundStatusView, "roundId">> = {},
): RoundStatusView {
  return {
    roundId,
    status: "Open",
    phase: "awaiting-drand",
    cursor: null,
    lastHash: null,
    nextAction: "wait",
    commitDeadline: null,
    revealDeadline: null,
    revealRound: 1,
    revealReady: false,
    commitClosed: false,
    revealWindowOpen: false,
    voidableAfter: null,
    bidderCount: 0,
    revealedCount: 0,
    winner: null,
    winningValue: null,
    clearingRule: "HighestBid",
    settlement: "none",
    guardSkip: null,
    guardSkipIndicator: null,
    lastKeeperAction: null,
    lastError: null,
    retryCount: 0,
    updatedAt: iso(NOW),
    ...overrides,
  };
}

function status(rounds: RoundStatusView[]): KeeperStatusResponse {
  return {
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBB",
    network: "Test SDF Network ; September 2015",
    uptimeSeconds: 1,
    rounds,
    health: { rpc: "ok", drand: "ok", checkedAt: iso(NOW) },
    now: iso(NOW),
  };
}

describe("buildDeadlineForecast — urgency groups", () => {
  it("groups overdue, imminent, soon and upcoming deadlines", () => {
    const snapshot = status([
      round("1", {
        commitDeadline: NOW - 60,
        revealDeadline: NOW + 60,
        voidableAfter: NOW + DEADLINE_SOON_SECONDS,
      }),
      round("2", {
        commitDeadline: NOW + DEADLINE_SOON_SECONDS + 1,
        revealDeadline: NOW + 7200,
        voidableAfter: NOW + 7201,
      }),
    ]);

    const forecast = buildDeadlineForecast(snapshot, { lookaheadSeconds: 86_400 });

    assert.deepEqual(
      forecast.groups.overdue.map((entry) => [entry.roundId, entry.kind]),
      [["1", "commit"]],
    );
    assert.deepEqual(
      forecast.groups.imminent.map((entry) => [entry.roundId, entry.kind]),
      [["1", "reveal"]],
    );
    assert.deepEqual(
      forecast.groups.soon.map((entry) => [entry.roundId, entry.kind]),
      [["1", "void"]],
    );
    assert.deepEqual(
      forecast.groups.upcoming.map((entry) => [entry.roundId, entry.kind]),
      [
        ["2", "commit"],
        ["2", "reveal"],
        ["2", "void"],
      ],
    );
    assert.deepEqual(forecast.counts, {
      overdue: 1,
      imminent: 1,
      soon: 1,
      upcoming: 3,
      unavailable: 0,
    });
  });

  it("a deadline exactly at now is imminent, not overdue", () => {
    const forecast = buildDeadlineForecast(
      status([round("1", { commitDeadline: NOW })]),
    );

    assert.equal(forecast.groups.overdue.length, 0);
    assert.deepEqual(
      forecast.groups.imminent.map((entry) => [entry.roundId, entry.kind]),
      [["1", "commit"]],
    );
  });

  it("uses the configured imminent and soon thresholds", () => {
    const forecast = buildDeadlineForecast(
      status([
        round("1", {
          commitDeadline: NOW + DEADLINE_IMMINENT_SECONDS,
          revealDeadline: NOW + DEADLINE_SOON_SECONDS,
        }),
      ]),
    );

    assert.equal(forecast.groups.imminent.length, 1);
    assert.equal(forecast.groups.soon.length, 1);
  });
});

describe("buildDeadlineForecast — look-ahead window", () => {
  it("includes a deadline exactly at the boundary and excludes the next second", () => {
    const forecast = buildDeadlineForecast(
      status([
        round("1", {
          commitDeadline: NOW + 100,
          revealDeadline: NOW + 101,
          voidableAfter: null,
        }),
      ]),
      { lookaheadSeconds: 100 },
    );

    assert.equal(forecast.horizon, NOW + 100);
    assert.deepEqual(
      forecast.groups.imminent.map((entry) => [entry.roundId, entry.kind]),
      [["1", "commit"]],
    );
    assert.equal(forecast.groups.upcoming.length, 0);
    assert.deepEqual(forecast.excluded, { terminal: 0, beyondHorizon: 1 });
    assert.deepEqual(
      forecast.groups.unavailable.map((entry) => [entry.roundId, entry.kind]),
      [["1", "void"]],
    );
  });

  it("keeps overdue deadlines when the window is zero", () => {
    const forecast = buildDeadlineForecast(
      status([round("1", { commitDeadline: NOW - 1 })]),
      { lookaheadSeconds: 0 },
    );

    assert.equal(forecast.groups.overdue.length, 1);
  });

  it("a wider window includes deadlines a narrower one excludes", () => {
    const snapshot = status([
      round("1", {
        commitDeadline: NOW + 4_000,
        revealDeadline: NOW + 8_000,
        voidableAfter: NOW + 12_000,
      }),
    ]);

    const narrow = buildDeadlineForecast(snapshot, { lookaheadSeconds: 5_000 });
    const medium = buildDeadlineForecast(snapshot, { lookaheadSeconds: 9_000 });
    const wide = buildDeadlineForecast(snapshot, { lookaheadSeconds: 13_000 });

    assert.equal(narrow.groups.upcoming.length, 1);
    assert.equal(narrow.excluded.beyondHorizon, 2);
    assert.equal(medium.groups.upcoming.length, 2);
    assert.equal(medium.excluded.beyondHorizon, 1);
    assert.equal(wide.groups.upcoming.length, 3);
    assert.equal(wide.excluded.beyondHorizon, 0);
  });

  it("rejects an invalid look-ahead window", () => {
    assert.throws(
      () => buildDeadlineForecast(status([]), { lookaheadSeconds: -1 }),
      /non-negative finite number/,
    );
    assert.throws(
      () => buildDeadlineForecast(status([]), { lookaheadSeconds: Number.NaN }),
      /non-negative finite number/,
    );
  });
});

describe("buildDeadlineForecast — unavailable and terminal rounds", () => {
  it("keeps unavailable deadline times in a separate group", () => {
    const forecast = buildDeadlineForecast(
      status([round("3", { status: "Unknown" })]),
    );

    assert.equal(forecast.groups.unavailable.length, 3);
    assert.deepEqual(
      forecast.groups.unavailable.map((entry) => entry.kind),
      ["commit", "reveal", "void"],
    );
    assert.equal(forecast.groups.overdue.length, 0);
    assert.equal(forecast.groups.imminent.length, 0);
    assert.equal(forecast.groups.soon.length, 0);
    assert.equal(forecast.groups.upcoming.length, 0);
    assert.equal(forecast.counts.unavailable, 3);
  });

  it("excludes terminal rounds even when their deadlines are in range", () => {
    const forecast = buildDeadlineForecast(
      status([
        round("1", {
          status: "Settled",
          commitDeadline: NOW + 100,
          revealDeadline: NOW + 200,
          voidableAfter: NOW + 300,
        }),
        round("2", {
          status: "Voided",
          commitDeadline: NOW + 100,
        }),
        round("3", { commitDeadline: NOW + 5_000 }),
      ]),
    );

    assert.deepEqual(forecast.excluded, { terminal: 2, beyondHorizon: 0 });
    assert.deepEqual(
      forecast.groups.upcoming.map((entry) => entry.roundId),
      ["3"],
    );
    assert.doesNotMatch(JSON.stringify(forecast.groups), /"roundId":"[12]"/);
  });
});

describe("buildDeadlineForecast — completed phases", () => {
  it("leaves out past deadlines of phases a round has completed", () => {
    const forecast = buildDeadlineForecast(
      status([
        round("1", {
          status: "Revealing",
          commitDeadline: NOW - 600,
          revealDeadline: NOW + 60,
          voidableAfter: NOW + 1_800,
        }),
        round("2", {
          status: "Cleared",
          commitDeadline: NOW - 1_200,
          revealDeadline: NOW - 600,
          voidableAfter: NOW + 1_800,
        }),
      ]),
    );

    assert.equal(forecast.groups.overdue.length, 0);
    assert.deepEqual(
      forecast.groups.imminent.map((entry) => [entry.roundId, entry.kind]),
      [["1", "reveal"]],
    );
    assert.deepEqual(
      forecast.groups.soon.map((entry) => [entry.roundId, entry.kind]),
      [["1", "void"], ["2", "void"]],
    );
  });

  it("still reports a reveal deadline missed while revealing", () => {
    const forecast = buildDeadlineForecast(
      status([round("1", { status: "Revealing", revealDeadline: NOW - 1 })]),
    );

    assert.deepEqual(
      forecast.groups.overdue.map((entry) => entry.kind),
      ["reveal"],
    );
  });
});

describe("buildDeadlineForecast — deterministic ordering", () => {
  it("sorts equal deadlines by exact round id, not lexicographically", () => {
    const deadline = NOW + 5_000;
    const forecast = buildDeadlineForecast(
      status([
        round("10", { commitDeadline: deadline }),
        round("9", { commitDeadline: deadline }),
        round("2", { commitDeadline: deadline }),
      ]),
    );

    assert.deepEqual(
      forecast.groups.upcoming.map((entry) => entry.roundId),
      ["2", "9", "10"],
    );
  });

  it("orders equal deadlines for the same round as commit, reveal, void", () => {
    const deadline = NOW + 5_000;
    const forecast = buildDeadlineForecast(
      status([
        round("1", {
          commitDeadline: deadline,
          revealDeadline: deadline,
          voidableAfter: deadline,
        }),
      ]),
    );

    assert.deepEqual(
      forecast.groups.upcoming.map((entry) => entry.kind),
      ["commit", "reveal", "void"],
    );
  });

  it("compares round ids exactly beyond Number precision", () => {
    assert.equal(compareRoundIdsExact("9", "10"), -1);
    assert.equal(
      compareRoundIdsExact("9007199254740993", "9007199254740992"),
      1,
    );
    assert.equal(compareRoundIdsExact("42", "42"), 0);
  });
});

describe("buildDeadlineForecast — output", () => {
  it("renders stable JSON that round-trips", () => {
    const forecast = buildDeadlineForecast(
      status([
        round("7", {
          commitDeadline: NOW + 60,
          revealDeadline: NOW + 1_800,
          voidableAfter: NOW + 7_200,
        }),
      ]),
    );

    const json = formatDeadlineForecastJson(forecast);

    assert.deepEqual(JSON.parse(json), forecast);
    assert.match(json, /"roundId": "7"/);
    assert.match(json, /"kind": "commit"/);
    assert.match(json, /"kind": "reveal"/);
    assert.match(json, /"kind": "void"/);
  });

  it("renders a human-readable forecast with every group", () => {
    const forecast = buildDeadlineForecast(
      status([
        round("1", {
          commitDeadline: NOW - 1,
          revealDeadline: NOW - 1,
          voidableAfter: NOW - 1,
        }),
        round("2", {
          commitDeadline: NOW + 60,
          revealDeadline: NOW + 60,
          voidableAfter: NOW + 60,
        }),
        round("3", {
          commitDeadline: NOW + 1_800,
          revealDeadline: NOW + 1_800,
          voidableAfter: NOW + 1_800,
        }),
        round("4", {
          commitDeadline: NOW + 7_200,
          revealDeadline: NOW + 7_200,
          voidableAfter: NOW + 7_200,
        }),
        round("5", { status: "Unknown" }),
      ]),
    );

    const text = formatDeadlineForecast(forecast);

    assert.match(text, /Overdue \(3\)/);
    assert.match(text, /Imminent \(3\)/);
    assert.match(text, /Soon \(3\)/);
    assert.match(text, /Upcoming \(3\)/);
    assert.match(text, /Unavailable \(3\)/);
    assert.match(text, /round 5\s+commit\s+unavailable/);
    assert.match(text, /Excluded: 0 terminal round\(s\), 0 deadline\(s\) beyond the look-ahead/);
  });
});

describe("parseDeadlineCliArgs", () => {
  it("returns null for a normal keeper run", () => {
    assert.equal(parseDeadlineCliArgs([], {}), null);
    assert.equal(parseDeadlineCliArgs(["--help"], {}), null);
  });

  it("uses the default look-ahead window", () => {
    assert.deepEqual(parseDeadlineCliArgs(["--deadlines"], {}), {
      lookaheadSeconds: DEFAULT_DEADLINE_LOOKAHEAD_SECONDS,
      json: false,
    });
  });

  it("parses an explicit look-ahead window and JSON output", () => {
    assert.deepEqual(
      parseDeadlineCliArgs(["--deadlines", "--lookahead", "60", "--json"], {}),
      { lookaheadSeconds: 60, json: true },
    );
    assert.deepEqual(
      parseDeadlineCliArgs(["forecast", "--lookahead=120"], {}),
      { lookaheadSeconds: 120, json: false },
    );
  });

  it("reads the look-ahead window from the environment", () => {
    assert.deepEqual(
      parseDeadlineCliArgs(["--deadlines"], {
        KEEPER_DEADLINE_LOOKAHEAD_SECONDS: "30",
      }),
      { lookaheadSeconds: 30, json: false },
    );
  });

  it("rejects unknown arguments and invalid values", () => {
    assert.throws(
      () => parseDeadlineCliArgs(["--deadlines", "--bogus"], {}),
      /unknown argument/,
    );
    assert.throws(
      () => parseDeadlineCliArgs(["--deadlines", "--lookahead", "soon"], {}),
      /non-negative number of seconds/,
    );
  });
});
