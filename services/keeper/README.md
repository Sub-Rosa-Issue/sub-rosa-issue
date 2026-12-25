<!-- SPDX-License-Identifier: MIT -->
# Keeper Service

The Sub Rosa keeper service is a permissionless TypeScript node application that can run single-shot lifecycle operations or run in watch mode to automatically monitor and drive in-flight rounds to completion. A built-in status HTTP API exposes keeper-observed round state for pilots and dashboards.

## Quick start

```bash
pnpm install
pnpm --filter @sub-rosa/keeper run watch
```

## Commands

| Command | Purpose |
|---------|---------|
| `npm run start` | One-shot keep: open + reveal a single round |
| `npm run forecast` | Read-only forecast of upcoming commit, reveal and void deadlines |
| `npm run watch` | Long-running watch mode (poll + act on in-flight rounds) |
| `npm run serve` | Watch mode **plus** the status HTTP API in one process |
| `npm run queue add N` | Add a round to the persisted watch queue |
| `npm run queue list` | List tracked rounds and their latest status |
| `npm run queue progress [--store <path>] [--checkpoint <path>] [--json]` | Read-only elapsed-progress report, oldest progress first |
| `npm run queue remove N` | Remove a round from the queue |
| `npm run queue claim N` | Take the exclusive lease on a round |
| `npm run queue release N` | Give back a lease this owner holds |
| `npm run queue reconcile` | Read-only report of where the saved queue and the checkpoint disagree |
| `npm run queue inspect-work N` | Read-only listing of stored work for a round, several rounds, or `all` |

## Deadline forecast

`npm run forecast` is a strictly read-only operator view built from the same
status snapshot the HTTP API serves. It reads the persisted store and on-chain
round state, then groups upcoming commit, reveal and void deadlines by urgency.
It never signs, submits or schedules anything, and it does not require
`KEEPER_SECRET`.

```bash
# Default 24-hour look-ahead, human-readable
ROUND_CONTRACT_ID=C... npm run forecast

# Custom look-ahead window and JSON output
ROUND_CONTRACT_ID=C... npm run forecast -- --lookahead 3600 --json

# Equivalent direct invocation
ROUND_CONTRACT_ID=C... node --import tsx src/run.ts --deadlines --lookahead 3600
```

| Group | Meaning |
|-------|---------|
| `overdue` | Deadline is earlier than now |
| `imminent` | Deadline is within 15 minutes (`DEADLINE_IMMINENT_SECONDS`) |
| `soon` | Deadline is within 1 hour (`DEADLINE_SOON_SECONDS`) |
| `upcoming` | Deadline is inside the look-ahead window but later than `soon` |
| `unavailable` | The status snapshot could not provide that deadline |

Settled and Voided rounds are excluded. A deadline exactly at
`now + look-ahead` is included. Entries inside a group sort by deadline, then by
exact round id (numeric, so `9` precedes `10`), then commit → reveal → void.
`--json` prints the same structure as stable JSON.

| Env var | Default | Description |
|---------|---------|-------------|
| `KEEPER_DEADLINE_LOOKAHEAD_SECONDS` | `86400` | Default forecast look-ahead window; `--lookahead` overrides it |

## Status HTTP API

The status API is served by `npm run serve` (or any process that calls `createStatusServer()`). It is **read-only** — it inspects on-chain state via the same `SubRosaClient` the watch loop uses, and serves the persisted store as stable JSON. No signing material, no secrets.

### Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/status` | Full status: all tracked rounds, health, uptime |
| `GET` | `/status/backlog` | Aggregate queue backlog: counts, retry buckets, collection time |
| `GET` | `/status/rounds/:id` | Single-round status view |
| `GET` | `/status/health` | Health only (RPC + Drand) |
| `GET` | `/healthz` | Liveness probe — cheap, suitable for load balancers |
| `GET` | `/` | Service info + endpoint list |

Every status response, including `405` and `404`, sends `content-type: application/json`, `cache-control: no-store`, `x-content-type-options: nosniff`, `x-frame-options: DENY`, and `content-security-policy: frame-ancestors 'none'`. These headers are fixed in `KEEPER_STATUS_RESPONSE_HEADERS`.

All endpoints only accept `GET` requests. Any non-`GET` method (`POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`, etc.) is rejected at the server boundary with HTTP `405 Method Not Allowed`, an `Allow: GET` response header, and a JSON `{ "error": "method not allowed", "method": "<VERB>", "allow": ["GET"], "available": [...] }` body without invoking RPC or Drand readers.

### Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `KEEPER_STATUS_HOST` | `127.0.0.1` | Bind address for the status API |
| `KEEPER_STATUS_PORT` | `8090` | Port for the status API |
| `KEEPER_STATUS_ENABLE` | `true` | Set to `false` to disable the status API in `serve` |

### Example

```bash
KEEPER_STATUS_PORT=8090 npm run serve
curl http://127.0.0.1:8090/status | jq .
```

Response shape (typed in `@sub-rosa/sdk` as `KeeperStatusResponse`):

```json
{
  "contractId": "C...",
  "network": "Test SDF Network ; September 2015",
  "uptimeSeconds": 42,
  "rounds": [
    {
      "roundId": "1",
      "status": "Open",
      "phase": "awaiting-drand",
      "nextAction": "open reveal when the configured Drand round is published",
      "commitDeadline": 1767043200,
      "revealDeadline": 1767046800,
      "revealRound": 100,
      "revealReady": false,
      "commitClosed": false,
      "revealWindowOpen": false,
      "voidableAfter": 1767050400,
      "bidderCount": 2,
      "revealedCount": null,
      "winner": null,
      "winningValue": null,
      "clearingRule": "HighestBid",
      "settlement": "none",
      "guardSkip": null,
      "guardSkipIndicator": null,
      "lastKeeperAction": null,
      "lastError": null,
      "retryCount": 0,
      "updatedAt": "2026-06-29T15:30:00.000Z"
    }
  ],
  "health": { "rpc": "ok", "drand": "ok", "checkedAt": "..." },
  "now": "..."
}
```

### Queue backlog

`GET /status/backlog` returns a read-only aggregate snapshot of the persisted
queue scoped to the configured contract and network. It reads only queue and
store state: it does not fetch ledger data, mutate leases, or include round,
wallet, or contract identifiers.

```json
{
  "available": true,
  "counts": { "queued": 2, "inFlight": 1, "terminal": 4 },
  "retryBuckets": { "0": 2, "1": 1, "2-3": 0, "4-7": 0, "8+": 0 },
  "collectedAt": "2026-06-29T15:30:00.000Z"
}
```

- `counts`: Each in-scope round is counted once as `queued`, `inFlight`, or
  `terminal` (`Settled` / `Voided`).
- `retryBuckets`: Active (queued + in-flight) rounds grouped by retry count:
  `0`, `1`, `2-3`, `4-7`, `8+`.
- `collectedAt`: ISO-8601 collection timestamp.
- `available`: `false` with HTTP `503` and
  `{ "available": false, "error": "queue backlog unavailable" }` when store or
  queue state cannot be read. An empty queue is `200` with all counts at `0`.

### Round status fields

- `status`: on-chain lifecycle (`Unknown | Open | Revealing | Cleared | Settled | Voided | NotFound`).
- `phase`: keeper-actionable phase (`awaiting-drand | stale-open | revealing | awaiting-clear | ready-to-clear | ready-to-settle | complete`).
- `revealReady`: `true` when the keeper could open the reveal window on the next tick (Drand round R published).
- `commitClosed`, `revealWindowOpen`: wall-clock flags derived from `commit_deadline` / `reveal_deadline`.
- `voidableAfter`: unix seconds after which a still-Open round can be voided (reveal_deadline + 3600s grace).
- `bidderCount`, `revealedCount`: from the on-chain bidder index / bid states; `null` when unreachable.
- `settlement`: `pending | submitted | terminal | none` — reflects the in-memory settlement guard.
- `guardSkip`: the typed reason the settlement guard last refused a submission for this round, or `null`. Shape: `{ action, reason, detail, at }` where `reason` is one of `already_settled | round_voided | not_cleared | missing_winner | bidder_page_incomplete | refund_missing | winner_mismatch | void_not_open | void_grace_not_elapsed`. It is set only when the keeper looked at a settle or a void and did **not** submit it because the round contract would have rejected the transaction (or the local view could not prove the refund set).
- `guardSkipIndicator`: `"<action> refused: <reason>"` — the same refusal, flattened for logs and dashboards.
- `lastKeeperAction`: human-readable summary of the last mutation the keeper performed for this round.
- `lastError`, `retryCount`: tick failure tracking.

### Health

- `/healthz` returns `200` only when both RPC and Drand respond. Any error → `503`. Cheap enough for a liveness probe.
- `/status/health` returns the same health shape plus a timestamp, but runs the full round-building pass (more RPC load — use for readiness, not liveness).

## Request timeouts

The keeper reaches Soroban RPC through `SubRosaClient`, so each RPC request is
bounded by the shared default of 10 000 ms (`rpcTimeoutMs` overrides it, 100 to
300 000 ms). See [External request timeouts](../../docs/INTEGRATION.md#external-request-timeouts).

## Pilot deployment notes

1. **Run `serve`, not `watch`, in production.** The combined process gives you the status API alongside the keeper loop. Both share the same RPC budget and the same persisted store.
2. **Bind the status API to a private interface** (`KEEPER_STATUS_HOST=127.0.0.1` or an internal container network). It is read-only but reveals which rounds the keeper is tracking.
3. **Put a reverse proxy (nginx, Caddy) in front** if you need TLS or auth. The status API itself performs no auth — pilots and dashboards should be on a trusted network or behind an auth proxy.
4. **Poll `/healthz` from your orchestrator** for liveness. Poll `/status` for dashboards. Do not hammer `/status` faster than the keeper's poll interval (`WATCH_POLL_MS`, default 15s) — the response is built on-demand from on-chain state.
5. **The status API does not require `KEEPER_SECRET`.** It only reads on-chain state. If you run the keeper in a separate process from the status API, give the status process a read-only `SubRosaClient` (no `secretKey`).
6. **Failure states are visible, not hidden.** A round whose on-chain lookup fails is surfaced with `status: "Unknown"` or `status: "NotFound"` and the `lastError` field populated. The process does not crash on upstream errors.
7. **Secrets in responses: none.** The status API never emits secret keys, signed transactions, or bidder private data. Bidder *addresses* (public on-chain identifiers) are included so dashboards can show bidder counts.

## Watch Checkpoint (restart safety)

The in-memory settlement guard is lost on restart. The **watch checkpoint** is the durable version: a small local JSON file (default `.keeper-checkpoint.json`, override with `KEEPER_CHECKPOINT_PATH`) that records how far each round got, so a crash after a confirmed reveal, clear, or settle does not broadcast that step again.

### Checkpoint format

```json
{
  "version": 1,
  "network": "Test SDF Network ; September 2015",
  "contractId": "C...",
  "rounds": {
    "1": {
      "roundId": "1",
      "completedSteps": ["open-reveal", "reveal", "clear", "settle"],
      "lastCompletedStep": "settle",
      "lastTransactionHash": "0x…",
      "stepHashes": { "settle": "0x…" },
      "updatedAt": "2026-09-30T00:00:00.000Z"
    }
  }
}
```

| Field | Meaning |
|-------|---------|
| `network` / `contractId` | The deployment the cursor was recorded for. |
| `completedSteps` | Steps observed complete, in completion order. |
| `lastCompletedStep` | The cursor position — the last step this process finished. |
| `lastTransactionHash` | Transaction hash of the last step, when the SDK exposes one. |
| `stepHashes` | Per-step hashes, re-verified on every startup. |
| `updatedAt` | ISO-8601 timestamp of the last write. |

Steps tracked: `open-reveal`, `reveal`, `clear`, `settle`, `void`.

### Startup validation

1. **Binding.** If `network` or `contractId` on disk does not match the process configuration, the keeper refuses to start (`KeeperCheckpointMismatchError`) instead of replaying a cursor from another deployment. Point `KEEPER_CHECKPOINT_PATH` at a per-deployment file, or delete the file when you switch networks.
2. **Hash verification.** Every recorded `stepHashes` entry is re-checked (when a verifier is wired in). A hash that comes back `failed` or `missing` is rolled back so the step is retried; a `confirmed` hash is trusted even if the RPC replica still reports the pre-step status.
3. **Chain reconciliation.** Cursor entries with no hash to verify are checked against the on-chain status. If the chain cannot prove the step happened, the entry is dropped rather than stranding the round.

`open-reveal` is recorded but never used to skip work: whether the reveal window is open is already authoritative on-chain, and trusting the cursor there could strand an Open round. An unreadable or corrupted checkpoint file is backed up (`*.corrupted.<ts>`) and the keeper starts from a fresh cursor rather than guessing.

### Dry-run

`KEEPER_DRY_RUN=true npm run start` prints the checkpoint it *would* write — path, binding, proposed step, and the exact file content — inside the dry-run summary. It submits no transactions (`transactionsSubmitted: 0`) and writes nothing (`checkpoint.filesWritten: 0`). If the existing checkpoint would block a live run, the summary reports it as `checkpoint.mismatch` (`network` or `contractId`).

## Persisted Queue / Store

## Persisted Queue / Store

In watch mode, the keeper maintains a small local JSON store (by default `.keeper-store.json`) to remember which rounds it is tracking across restarts. The store allows the keeper to survive container restarts and resume watching exactly where it left off.

### Store Format

The store file is a plain JSON file, making it safe and easy for operators to inspect or modify manually if necessary.

```json
{
  "rounds": {
    "1": {
      "roundId": "1",
      "contractId": "CAPTODBCDE...",
      "network": "Test SDF Network ; September 2015",
      "lastStatus": "Open",
      "retryCount": 0,
      "lastError": "Some optional error text",
      "lastAction": "opened, revealed×2"
    }
  }
}
```

- `lastStatus`: The on-chain status observed during the last tick (e.g. `Open`, `Revealing`, `Settled`, `Voided`).
- `lastAction`: A human-readable summary of the mutations performed by the keeper (e.g. `opened`, `voided`).
- `retryCount`: How many consecutive times the keeper tick threw an exception for this round.

### Consuming the status API from TypeScript

The `@sub-rosa/sdk` package ships typed response shapes and a tiny fetch client:

```ts
import { KeeperStatusClient } from "@sub-rosa/sdk";

const client = new KeeperStatusClient({ baseURL: "http://127.0.0.1:8090" });
const status = await client.getStatus();
for (const round of status.rounds) {
  logger.info("round-status", "round status", { roundId: round.roundId.toString(), status: round.status, phase: round.phase });
}
```

The client throws `StatusApiError` on non-2xx responses and parses the stable JSON shapes (`KeeperStatusResponse`, `KeeperRoundStatusView`, `KeeperHealthResponse`) defined in `@sub-rosa/sdk`.

### Completed Round Cleanup
The watch loop automatically filters out rounds with a `lastStatus` of `"Settled"` or `"Voided"`. These completed rounds remain in the JSON file for historical audit logs but are practically "pruned" from active RPC polling to save resources. If you want to delete them entirely, use the CLI.

## Completed archive export

Export a bounded, read-only page before a fixed cutoff:

```ts
const page = store.exportCompleted({
  cutoffMs: Date.parse("2026-12-21T12:00:00Z"),
  limit: 100,
});
console.log(page);
```

Expected shape:

```json
{"version":1,"cutoff":"2026-12-21T12:00:00.000Z","records":[{"version":1,"roundId":"42","outcome":"Settled","completedAt":"2026-12-20T10:00:00.000Z"}],"counts":{"Settled":1,"Voided":0},"nextCursor":null,"complete":true}
```

Pass `nextCursor` back on the next call to resume. Interrupted writes preserve the existing output file and never claim completion.

### CLI Queue Management

You can manage the queue explicitly via the included CLI:

```bash
# Add a round to watch (inherits contract and network from ENV)
npm run queue add 42

# List all watched rounds, their statuses, retry metrics, and any lease
npm run queue list

# Report elapsed time since the last checkpoint without changing either file
npm run queue progress --json

# Stop watching a round and delete it from the store
npm run queue remove 42

# Take the round's lease (owner comes from KEEPER_OWNER, default queue-cli-<pid>)
npm run queue claim 42

# Give the round back (only the owning KEEPER_OWNER may release it)
npm run queue release 42
```

### Queue progress report

The progress report uses the checkpoint's `updatedAt` time and the watch
store's current phase and retry count. Active `awaiting-drand` and
`awaiting-clear` rounds are considered overdue after 30 minutes without a
checkpoint; other active phases use 15 minutes. Three or more consecutive
retries trigger review regardless of elapsed time. Missing, invalid, or
future-dated checkpoint timestamps (or an unknown phase) are reported as
`insufficient evidence`; terminal `Settled` and `Voided` rounds remain
`terminal` regardless of checkpoint age. The report is informational only:
it does not alter watcher scheduling, the queue store, or checkpoint files.

### Reconciling the queue and the checkpoint after a restart

The queue (`KEEPER_STORE_PATH`) and the checkpoint (`KEEPER_CHECKPOINT_PATH`) are
written by different code at different moments, so after a crash they can
disagree about a round. Before you resume watching, look at where:

```bash
npm run queue reconcile                       # paths from the environment
npm run queue reconcile --store q.json --checkpoint c.json
npm run queue reconcile --json                # same report as stable JSON
```

The command only reads. It takes no lease, creates no file, and does not move a
corrupted file aside the way the keeper does when it starts, so it is safe to run
against a live keeper's files, and twice on the same files it prints the same
bytes.

Records are matched on **network, contract and normalized round id**. A checkpoint
is bound to one network and contract; a queue record that names neither matches
the checkpoint's (marked `assumedScope`). Round ids are compared as strings, so ids
beyond `Number.MAX_SAFE_INTEGER` and the same id on two contracts never merge.
The report keeps four lists apart:

| List | Reason codes |
|------|--------------|
| `consistent` | none |
| `missingCounterparts` | `missing-checkpoint` (queue only), `missing-store` (checkpoint only) |
| `terminalDisagreements` | `store-terminal-checkpoint-open`, `checkpoint-terminal-store-open`, `terminal-status-mismatch` |
| `skipped` | `invalid-record`, `invalid-round-id`, `duplicate-record` |

Only terminal progress is compared, using the checkpoint's own step to status
mapping (`STEP_SATISFIED_BY_STATUS`): a recorded `settle` is satisfied by `Settled`
or `Voided`, a recorded `void` only by `Voided`. Other differences (for example the
queue still saying `Open` while the checkpoint has `reveal`) are normal while a
keeper runs and count as consistent.

Exit codes tell a report with problems apart from no report at all:

| Exit | Meaning |
|------|---------|
| `0` | Both files read, no discrepancies |
| `1` | Both files read, and something needs a look (any list other than `consistent` is not empty) |
| `2` | The store file, or a checkpoint file that exists but cannot be used, is empty, not JSON, or the wrong shape or version: no report. With `--json`, `{"ok": false, "errors": [...]}` with codes such as `file-missing`, `invalid-json`; the message never repeats the file's content |
| `64` | Bad command line |

A missing checkpoint file is not an error. Both `queue progress` and `queue
reconcile` treat it as an empty checkpoint without creating it: progress reports
the rounds with `insufficient evidence`, and reconcile lists the queue rounds as
`missing-checkpoint` in `missingCounterparts` (exit `0` when the queue is also
empty, exit `1` when there are discrepancies).

## Offline inspection of queued work by round

Operators can inspect the jobs associated with one round (or a comma-separated
selection of rounds, or `all`) without starting a keeper. `inspect-work` reads the
saved store in read-only mode: it never creates, rewrites, or backs up the file,
even when the store is corrupted. The round selection is validated, records are
ordered by round id (numeric ascending) with source order kept for ties, and
matching work is grouped by next `step` and queue `state`. Retry metadata
(`retry.count`, `retry.lastError`, `retry.lastAction`) and lease details are
shown where the store has them. A lease is shown only when its contract and
network match the round, under the same rules `claim` uses.

```bash
# Human-readable output
KEEPER_STORE_PATH=.keeper-store.json npm run queue inspect-work 42

# Paged JSON with stable continuation
npm run queue inspect-work 42,43 --limit 20 --json
npm run queue inspect-work 42,43 --limit 20 --json --cursor <nextCursor>

# Inspect every stored round
npm run queue inspect-work all --json
```

A selection with no matching records returns an explicit empty result
(`"empty": true`, `total: 0`, `nextCursor: null`; text output says
`No queued work found ...`). An invalid round id, empty selection, unknown
option, bad limit, or cursor from another selection exits with status `1`.

Reproducible example. Given this `.keeper-store.json`:

```json
{
  "rounds": {
    "42": {
      "roundId": "42",
      "contractId": "CAPTODE...",
      "network": "Test SDF Network ; September 2015",
      "lastStatus": "Open",
      "phase": "awaiting-drand",
      "queueStatus": "queued",
      "retryCount": 1,
      "lastError": "rpc timeout",
      "lastAction": "opened"
    }
  }
}
```

Running:

```bash
KEEPER_STORE_PATH=.keeper-store.json npm run queue inspect-work 42 --json
```

prints:

```json
{
  "selection": {
    "rounds": [
      "42"
    ]
  },
  "total": 1,
  "count": 1,
  "empty": false,
  "groups": [
    {
      "step": "open-reveal",
      "state": "queued",
      "count": 1,
      "items": [
        {
          "roundId": "42",
          "contractId": "CAPTODE...",
          "network": "Test SDF Network ; September 2015",
          "step": "open-reveal",
          "state": "queued",
          "status": "Open",
          "retry": {
            "count": 1,
            "lastError": "rpc timeout",
            "lastAction": "opened"
          },
          "lease": null,
          "sourceIndex": 0
        }
      ]
    }
  ],
  "nextCursor": null
}
```

## Exclusive round leases

Two keeper processes pointed at the same `KEEPER_STORE_PATH` must never reveal
or settle the same round at the same time. Before it ticks a round, the watch
loop claims an exclusive lease that is persisted in the store next to the
queue:

```json
{
  "owner": "keeper-4242-1f0d…",
  "roundId": "42",
  "network": "Test SDF Network ; September 2015",
  "contractId": "C…",
  "expiresAtMs": 1788060000000
}
```

- A claim is refused while a **live** lease for the same round, contract, and
  network is held by a different owner; the losing watcher skips the tick
  instead of submitting alongside the winner. A lease recorded for one contract
  id never blocks another contract's round.
- The lease is released only when the step reaches a terminal success
  (`Settled` / `Voided`) or a definitive contract failure. A transient failure
  — a dropped RPC connection, a timeout — keeps the lease so the same owner
  retries the round on the next tick.
- Leases expire on the injected clock, so a crashed owner stops locking the
  round after `KEEPER_LEASE_MS`. The expired lease can then be claimed again,
  once, by the next watcher.

| Env var | Default | Description |
|---------|---------|-------------|
| `KEEPER_OWNER` | generated per run | Lease owner id for this process. Set it to a stable value when you run the queue CLI against a live watcher's store. |
| `KEEPER_LEASE_MS` | `120000` | Round lease duration in milliseconds. |
