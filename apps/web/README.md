<!-- SPDX-License-Identifier: MIT -->
# `@sub-rosa/web`

Vite + React UI for the sealed-auction lifecycle, observer view, bidder
dashboard, and settlement rail.

## Low-bandwidth dashboard mode

The monitoring dashboard has two refresh modes:

- **Auto refresh** polls `VITE_DASHBOARD_ENDPOINT` every 30 seconds while the
  page is visible.
- **Low bandwidth** stops automatic polling. The **Update now** button performs
  a single refresh, and the last successful refresh time stays visible.

Polling pauses when the document becomes hidden. When the page becomes visible
again, the dashboard performs exactly one coalesced refresh instead of replaying
every missed interval. Manual clicks during an in-flight request also coalesce
into one follow-up request.

```bash
# from the repository root
pnpm --filter @sub-rosa/web dev
```

Open the dashboard, then:

1. Click **Low bandwidth**. The mode button becomes pressed.
2. Confirm no request is made after 30 seconds.
3. Click **Update now**. One request is made and the timestamp updates.
4. Hide the tab, wait, then return. One refresh is made, not one per missed
   interval.

Expected observable state after a successful refresh:

```text
Auto refresh: [pressed]   Low bandwidth: [ ]   Update now   Last successful refresh: 6/1/26, 6:00:00 PM
```

After clicking **Low bandwidth**:

```text
Auto refresh: [ ]   Low bandwidth: [pressed]   Update now   Last successful refresh: 6/1/26, 6:00:00 PM
```

If a refresh fails, the previous round data and timestamp remain visible and
the error state is shown. Responses that started before a mode switch or before
the component unmounted are ignored.

## Tests

```bash
pnpm --filter @sub-rosa/web test
```

`src/hooks/useDashboardData.refresh.test.tsx` covers visibility changes, a
manual refresh during a pending request, failed requests, stale responses after
a mode switch, and unmount. Expected result:

```text
ℹ tests 6
ℹ pass 6
ℹ fail 0
```
