<!-- SPDX-License-Identifier: MIT -->
# `@sub-rosa/agent`

Autonomous sealed-bid agents. A bidder verifies a principal-signed session
mandate, pays the x402 appraisal API, seals a bid to a Drand round, and commits
it with its session key.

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

## Tests

```bash
pnpm --filter @sub-rosa/agent test
```

The decision-trace suite covers full and partial runs, explicit skips,
incomplete/failed stages, repeated and out-of-order stages, private-field
stripping, output validation, and an offline file conversion.
