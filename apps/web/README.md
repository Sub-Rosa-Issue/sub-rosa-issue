# `@sub-rosa/web`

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
