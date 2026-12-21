# Sub Rosa Agent

## Appraisal latency summary

Call the bidder with `appraisalTimingSink` and an optional monotonic `appraisalClock`.

```ts
import { summarizeAppraisalLatency } from "@sub-rosa/agent/bidder";

const summary = summarizeAppraisalLatency([
  { status: "completed", durationMs: 80 },
  { status: "completed", durationMs: 620 },
  { status: "timeout", durationMs: 2500 },
]);
console.log(summary);
```

Expected output:

```json
{"version":1,"samples":3,"completed":2,"incomplete":1,"timeouts":1,"durationRangesMs":{"<100":1,"100-499":0,"500-999":1,"1000-2499":0,">=2500":1},"maxDurationMs":2500}
```

Text and JSON formatting functions exclude request bodies, bidder addresses, and payment references.
