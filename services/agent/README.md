<!-- SPDX-License-Identifier: MIT -->
# `@sub-rosa/agent`

## Demo trace checkpoints

Offline demo trace generation can resume from a versioned checkpoint. Checkpoints
contain only public scenario references and step names; they never contain
credentials or trace secrets.

```ts
await resumeDemoTraceGeneration(
  "artifacts/demo-checkpoint.json",
  scenario,
  ["prepare", "commit", "reveal", "settle"],
  runOfflineStep,
);
```

Completed steps are skipped on resume. A checkpoint for another scenario is
refused, and checkpoint writes use an atomic rename.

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
