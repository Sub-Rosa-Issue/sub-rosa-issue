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

## Public decision trace

`recorded bidder run JSON -> public decision trace JSON` is a local, offline
conversion. It reads one file, maps a fixed allowlist of stage fields, validates
the generated trace, and writes the result. It never imports the bidder runtime
and never opens a network connection.

```bash
pnpm --silent agent:trace fixtures/recorded-bidder-run.json
# or write to a file:
pnpm --silent agent:trace fixtures/recorded-bidder-run.json /tmp/public-trace.json
```

The input format is versioned as `subrosa-bidder-run/v1`:

```json
{
  "version": "subrosa-bidder-run/v1",
  "runId": "run-2026-06-01-agent-alpha",
  "bidder": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "roundId": 7,
  "recordedAt": "2026-06-01T17:00:00.000Z",
  "stages": [
    { "stage": "mandate", "status": "completed", "details": { "contractId": "C…" } },
    { "stage": "round", "status": "completed", "details": { "roundId": 7, "status": "Open" } },
    { "stage": "appraisal", "status": "started" }
  ]
}
```

Stage statuses are `completed`, `skipped`, `started`, `pending`, and `failed`.
Output events always follow the canonical order `mandate → round → appraisal →
seal → commit`, with `seq` starting at 0. `started`/`pending` map to
`incomplete`; unrecorded stages after the recorded prefix are `skipped` with
`reason: "not_reached"`.

Expected output for `fixtures/recorded-bidder-run.json` (abridged):

```json
{
  "version": "subrosa-public-decision-trace/v1",
  "runId": "run-2026-06-01-agent-alpha",
  "bidder": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "roundId": 7,
  "recordedAt": "2026-06-01T17:00:00.000Z",
  "events": [
    {
      "version": 1,
      "seq": 0,
      "stage": "mandate",
      "status": "completed",
      "label": "Verified session mandate",
      "at": "2026-06-01T17:00:00.100Z",
      "details": {
        "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        "principal": "GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        "maxBidUsdc": 200,
        "maxEscrowUsdc": 200,
        "maxAppraisalSpendUsdc": 1
      }
    }
  ],
  "counts": { "completed": 5, "skipped": 0, "incomplete": 0, "failed": 0 }
}
```

Private inputs (`attributes`, `itemRef`), session secrets, nonces, tlock
ciphertext, and auditor blobs are never copied. Unknown fields are dropped.
Repeated stages, gapped/out-of-order stages, and stages after a failed or
incomplete stage are rejected with `DecisionTraceError`.
