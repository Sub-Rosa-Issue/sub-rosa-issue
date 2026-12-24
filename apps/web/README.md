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
