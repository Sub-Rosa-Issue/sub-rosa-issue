# `@sub-rosa/web`

Browser UI for the Sub Rosa sealed auction demo, dashboard, and public trace
evidence. Everything in this package runs locally in the browser unless a
feature explicitly polls a configured read-only endpoint.

## Inspecting a saved dashboard snapshot

The dashboard can import one saved dashboard JSON file. The file is capped at
`MAX_DASHBOARD_SNAPSHOT_BYTES` (512 KiB), validated by the same
`assertDashboardData` check used for the live fixture, and projected through
the regular dashboard cards. While a snapshot is being inspected, live polling
is paused and a recorded-data banner is shown; exiting restores the previous
live view.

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
