# Sub Rosa web app

The monitoring dashboard lives in `src/pages/DashboardPage.tsx` and reads data
through `src/hooks/useDashboardData.ts`.

## Dashboard data freshness

`projectDashboardFreshness` in `src/dashboard/freshness.ts` builds a typed
freshness projection for each public dashboard section.

- `round` uses `meta.fetchedAt`.
- `keeper` uses the newest valid `keeper.lastActionAt` or action-history timestamp.
- `bidders` and `settlement` have no section timestamp and report `unknown`.
- Missing or invalid timestamps report `unknown`.
- Future timestamps have zero age and report `fresh`.

The dashboard shows the projection in `FreshnessBreakdown`, including last
observed time, age, source (`Fixture` or `Live`), and a text freshness status.
The age indicator updates on a local one-second timer without network requests.
A change of contract or round replaces the data and clears old observations.

### Reproducible example

```ts
import { DASHBOARD_FIXTURE } from "./src/dashboard/fixture";
import { projectDashboardFreshness } from "./src/dashboard/freshness";

const freshness = projectDashboardFreshness(DASHBOARD_FIXTURE, {
  nowMs: Date.parse("2026-06-01T17:20:00.000Z"),
  source: "fixture",
});

for (const section of freshness.sections) {
  console.log(
    `${section.label}: ${section.state} (${section.ageMs ?? "unknown"})`,
  );
}
```

Expected output:

```text
Round Status: stale (313800)
Keeper Status: stale (313800)
Bidder Progress: unknown (unknown)
Settlement: unknown (unknown)
```

## Lifecycle transcript helpers

The helpers in `src/demo/trace.ts` build transcript rows, calculate keyboard
targets and update playback state. See `src/demo/lifecycle-playback.test.ts`
for examples. The player still needs to connect these helpers to its controls.

## Accessible settlement announcements

`LiveSettlementCard` shows the public settlement state of the active round and keeps
a bounded visible history. It also renders a polite live region for screen
reader users. The transition model lives in
`src/lib/settlementTransitions.ts`, and `src/hooks/useSettlementAnnouncements.ts` derives
only public fields from the live round snapshot.

The model is scoped by network and round. Duplicate refreshes are dropped, and
a change is announced only after two identical observations agree. Burst
updates coalesce to the last stable state. History is capped (default 10
entries) and messages are truncated (default 240 characters). Pause and resume
controls stop or restart live announcements without clearing the history.

### Reproducible example

```ts
import { SettlementTransitionModel } from "./src/lib/settlementTransitions";

const model = new SettlementTransitionModel();
const base = {
  network: "Test SDF Network ; September 2015",
  roundId: "42",
  bidderCount: 2,
  revealedCount: 0,
  winner: null,
  winningValue: null,
};

model.observe({ ...base, phase: "Open" });
// Round #42 on Test SDF Network ; September 2015: Open. 0/2 bids revealed.

model.observe({ ...base, phase: "Open" });
// null (duplicate refresh)

const revealing = { ...base, phase: "Revealing", revealedCount: 1 } as const;
model.observe(revealing); // null (unconfirmed)
model.observe(revealing);
// Round #42 on Test SDF Network ; September 2015 changed from Open to Revealing. 1/2 bids revealed.

const nextRound = { ...base, roundId: "43", phase: "Open" } as const;
model.observe(nextRound);
// Round changed to #43 on Test SDF Network ; September 2015: Open. 0/2 bids revealed.
```

Expected history after these calls: three entries, in newest-first order.

Tests: `pnpm --filter @sub-rosa/web test` covers initial load, duplicate
snapshots, burst updates, round changes, pause/resume, bounded history, and the
absence of hidden bidder fields. The web package typecheck is
`pnpm --filter @sub-rosa/web typecheck`.

## Dashboard bidder directory

The dashboard directory sorts bidders by their visible label and then address,
filters only those same public identity fields, and paginates ten rows at a
time. Arrow keys move the selected row; Home and End select the first and last
matching entries. Selection is keyed to the round and is cleared if its bidder
is removed. Bid values are exposed only for revealed bidders during Revealing,
Cleared, or Settled; validity and settlement details are gated to their
respective phases. Search operates on the projected rows, never raw hidden
values.

Given the dashboard data from `useDashboardData`, this projection can be used
without rendering a component:

```ts
import {
  filterBidderDirectory,
  paginateBidderDirectory,
  projectBidderDirectory,
} from "./src/dashboard/bidder-directory";
import { DASHBOARD_FIXTURE } from "./src/dashboard/fixture";

const dashboardData = structuredClone(DASHBOARD_FIXTURE);
dashboardData.round.status = "Open";
const publicRows = projectBidderDirectory(dashboardData);
const target = publicRows[0]!;
const firstPage = paginateBidderDirectory(
  filterBidderDirectory(publicRows, target.address),
  0,
);
console.log(firstPage.entries.map(({ address, bidUsdc }) => ({
  address,
  bidUsdc,
})));
// [{ address: target.address, bidUsdc: null }] while the round is Open.
```

## Inspecting a saved dashboard snapshot

The dashboard can import one saved dashboard JSON file. The file is capped at
`MAX_DASHBOARD_SNAPSHOT_BYTES` (512 KiB), validated by the same
`assertDashboardData` check used for the live fixture, and projected through
the regular dashboard cards. While a snapshot is being inspected, a
recorded-data banner is shown and live updates stay in the background; exiting
returns to the current live view.

Sealed values are masked before rendering. An unrevealed bid keeps its public
escrow and commitment metadata but `bidUsdc` and `valid` become `null`, and the
round winner, winning bid, and settlement are hidden until the recorded round
status makes them public.

```ts
import { DASHBOARD_FIXTURE } from "./src/dashboard/fixture";
import { parseDashboardSnapshotJson } from "./src/dashboard/snapshot-import";

const snapshot = parseDashboardSnapshotJson(JSON.stringify(DASHBOARD_FIXTURE));
snapshot.round.status; // "Settled"

// Invalid input throws DashboardSnapshotImportError with code "invalid_schema"
// and the offending validator paths instead of rendering partial data.
```

## Comparing two saved public traces

Open the demo and choose the **Compare** tab. Two local trace fixtures are
validated with `assertDemoTrace`, aligned by lifecycle phase and occurrence, and
grouped into timing, missing-event, and outcome differences. The files are read
with the browser File API and never uploaded.

A short reproducible example:

```ts
import { DEMO_TRACE } from "./src/demo/demo-trace.generated";
import { compareDemoTraces } from "./src/demo/trace-compare";

const right = structuredClone(DEMO_TRACE);
[right.lifecycle[1], right.lifecycle[2]] = [right.lifecycle[2], right.lifecycle[1]];
right.meta.roundStatus = "Revealing";

const result = compareDemoTraces(DEMO_TRACE, right);
console.log(result.summary);
```

Expected output:

```text
{ timing: 2, missing: 0, outcome: 1 }
```

The two swapped lifecycle events are reported as `lifecycle_order` timing
differences, and the changed round status is reported as a `round_status`
outcome difference.
