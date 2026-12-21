<!-- Copyright (c) 2026 Sub Rosa contributors -->
# @sub-rosa/agent

Autonomous sealed-bid agent: verify the session mandate, pay for an appraisal,
seal a bid, commit it.

## Progress events

`runBidderAgent` can report how long each stage took, so an operator can tell a
slow appraisal from slow preparation or a slow commit.

```ts
import { createConsoleProgressReporter, runBidderAgent } from "@sub-rosa/agent";

await runBidderAgent({ ...config, onProgress: createConsoleProgressReporter() });
```

```
[bidder] prepare: started
[bidder] prepare: ok in 10 ms
[bidder] appraisal: started
[bidder] appraisal: ok in 400 ms
[bidder] seal: started
[bidder] seal: ok in 260 ms
[bidder] commit: started
[bidder] commit: ok in 1510 ms
```

Stages, in execution order:

| Stage       | Covers                                                                    |
| ----------- | ------------------------------------------------------------------------- |
| `prepare`   | mandate check, round read and eligibility, request body checks            |
| `appraisal` | the x402 payment, the appraisal response, the settled quote check         |
| `seal`      | bid sizing and sealing                                                    |
| `commit`    | final eligibility checks and the SDK `commit` call                        |

Each stage that runs emits `stage-started`, then `stage-completed` or
`stage-failed`. A stage after a failed one does not run, so it emits nothing.

An event holds only `type`, `stage`, `atMs`, and for the last two kinds
`durationMs` and `outcome`. Times come from `config.clock`, so tests can use a
fake clock. `outcome` is `"ok"` or a short public code such as
`appraisal_refused:QUOTE_EXPIRED`, `mandate_cap_refused`, or the SDK error code
for a failed commit (`SubRosaPreflightError#7`). It never holds an error
message, address, key, amount or URL.

The reporter cannot affect the run. If it throws, or returns a promise that
rejects, the error is ignored and the run goes on, so a broken reporter cannot
fail a bid or cause a second payment. Events are frozen. The return type and the
order of the work are the same with or without a reporter.

`onProgress` is separate from `onCommitStatus`, which still reports the
`pending`, `committed` and `failed` commit outcome with the bidder address.
