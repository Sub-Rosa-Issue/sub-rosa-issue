# @sub-rosa/sdk

TypeScript SDK for Sub Rosa sealed rounds on Stellar and Soroban.

## Read-only transaction progress observer

Use the transaction progress observer to follow a transaction that was already
submitted. The observer only reads status through the transport you provide. It
never signs or resubmits the transaction.

```ts
import {
  observeTransactionProgress,
  type TransactionStatusTransport,
} from "@sub-rosa/sdk";

// Read-only transport. Replace with Soroban RPC getTransaction in your app.
const transport: TransactionStatusTransport = async (reference) => {
  const record = await myReadOnlyStatusLookup(reference.hash);
  if (!record) return null; // temporary absence, keep polling
  return { phase: record.phase, hash: reference.hash, ledger: record.ledger };
};

const result = await observeTransactionProgress({
  reference: { hash: "deadbeef", networkPassphrase, contractId },
  transport,
  intervalMs: 1_500,
  timeoutMs: 30_000,
  onProgress: (snapshot) => console.log("status:", snapshot.phase),
});

console.log(result.outcome);
```

Example with a transport that returns `null`, then `pending`, then `success`:

```text
status: absent
status: pending
status: success
terminal
```

### Outcomes

- `terminal`: the transaction reached `success` or `failed`. Includes
  `lastSnapshot` and `elapsedMs`.
- `timeout`: the bounded `timeoutMs` expired while the transaction stayed
  pending, absent, or the transport kept failing. Includes `lastSnapshot` and
  `lastError`.
- `cancelled`: the caller aborted `signal` or called `observer.cancel()`.

### Behavior

- Pass a `PublicTransactionReference` (`hash` plus optional network and contract
  ids). No secret or key is accepted.
- `transport` is injectable. `null` or `undefined` from the transport means
  "temporarily absent" and polling continues.
- `onProgress` fires once per status change. Repeated identical snapshots are
  dropped, including same-phase updates with the same ledger and detail.
- Thrown transport errors are treated as temporary read failures and retried
  until the timeout.
- Use `signal` or `createTransactionProgressObserver(...).cancel()` to stop
  early. Both resolve with `outcome: "cancelled"`.

Tests: `pnpm --filter @sub-rosa/sdk test` (covers delayed visibility, repeated
status, terminal rejection, timeout, and cancellation).
# `@sub-rosa/sdk`

TypeScript client for reading and submitting Sub Rosa Round contract calls.

## Bidder enumeration

`client.bidders(roundId)` follows the contract's opaque cursors until `has_more`
is false. Each bidder is yielded once in first-commit order. A repeated bidder
or a page that cannot make consistent progress throws `SubRosaPaginationError`;
consumers must let that error abort the operation rather than use a partial set.
Receipt export uses this iterator too.

For manual paging, call `getBiddersPage(roundId, undefined, limit)` to start,
then pass `page.next_cursor` unchanged while `page.has_more` is true. The first
page fixes a snapshot count, excluding bidders who commit later; restart to
include those bidders. Tokens from another round or contract are rejected.
The [cursor format](../../contracts/round/ERRORS.md#bidder-cursor-encoding-v1)
is versioned and replaces the old numeric-offset ABI, so this SDK requires a
contract deployed with the matching generated bindings.

## Explaining a conservation report

`evaluateEscrowConservation` says whether a round's escrow balances. When it
does not, `describeEscrowConservation` explains it for an operator: by how many
units, in which operation, and whether the answer can be trusted.

```ts
import { describeEscrowConservation, renderEscrowConservationText } from "@sub-rosa/sdk";

const view = describeEscrowConservation(report, { phase: "settle" });
process.stdout.write(`${renderEscrowConservationText(view)}\n`);
JSON.stringify(view); // exact: every amount is a string of integer units
```

```
settle: VERIFIED MISMATCH (4 bidders)
  held 1000.0000001 USDC, moves 1000.0000000 = refunds 600.0000000 + winner 400.0000000 (payout 300.0000000)
  unaccounted +0.0000001 USDC (+1 unit): stays locked
  issues:
    [imbalance] escrow_stranded x1

void: INCOMPLETE EVIDENCE (3 bidders)
  held 90.0000000 USDC, moves 60.0000000 = refunds 60.0000000 + winner 0.0000000 (payout 0.0000000)
  unaccounted +30.0000000 USDC (+300000000 units), unverified
  issues:
    [evidence] bid_state_missing x1 (GBBBB)
    [evidence] cursor_stalled x1
    [imbalance] escrow_stranded x1
```

Run it yourself with `pnpm --filter @sub-rosa/sdk run example:conservation`.

- **Verdict.** `balanced`; `verified_mismatch` (the evidence is complete and the
  books do not balance); or `incomplete_evidence`, when the walk of the bidder
  index cannot be trusted. Evidence problems are `page_total_drift`,
  `duplicate_bidder`, `page_count_mismatch`, `cursor_stalled`,
  `bid_state_missing`, `index_mismatch`, `winner_not_indexed` and
  `escrow_locked`, and any code this SDK does not know. In that case the figures
  are what the walk saw, so they are marked `unverified`, never reported as an
  imbalance. `bidder_already_settled`, `round_wrong_status` and `no_winner` are
  verified problems: the walk was complete and the round is not in a state the
  operation accepts. A verified mismatch can therefore show a difference of zero
  when the round is only blocked.
- **Signed differences.** `differences.unaccounted` is `escrowHeld - moved`:
  positive means escrow would stay locked, negative means more would move than
  is held. `differences.winnerSurplus` is `winnerEscrow - payable`; negative means
  the winner's escrow cannot cover the payout.
- **Exact units.** All arithmetic is bigint. Amounts are `{ units, usdc }`
  strings, so `BigInt(view.amounts.escrowHeld.units)` recovers the exact value
  and a one-unit difference survives any size of escrow. `decimals` defaults to
  7, the decimal places of USDC on Stellar.
- **Issues** are grouped by code with a count, the distinct bidders and the first
  message; evidence first, then state, then imbalance.
- The report you pass in is never modified, and the view shares nothing with it.
  For a `SubRosaEscrowConservationError`, pass `error.report` and `error.phase`.

## Network configuration

Configure the RPC URL, network passphrase, and contract ID from the same deployment:

```ts
import { SubRosaClient } from "@sub-rosa/sdk";

const client = new SubRosaClient({
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  contractId: process.env.ROUND_CONTRACT_ID!,
  publicKey: process.env.STELLAR_PUBLIC_KEY,
});
```

`rpcUrl` must be `https://`. A plain `http://` URL is rejected with
`SubRosaClientConfigError` unless `allowHttp: true` is passed explicitly, and
that opt-in only applies off mainnet: when `networkPassphrase` is
`Public Global Stellar Network ; September 2015`, the client requires HTTPS
even if `allowHttp` is set and even for a loopback host. Mainnet socket traffic
carries signed envelopes, so there is no local node that could legitimately
serve it in the clear. `direct RPC` submits, `getTransaction` polling, and the
contract bindings all get the same `allowHttp` value, so no path can silently
downgrade to plaintext. The mainnet readiness report also reports a `block`
(not a warning) for a plaintext RPC URL.

On the first contract call, the client asks the RPC for its actual network
passphrase and confirms that `contractId` exists on that network. The result is
cached for later calls. A mismatch throws `SubRosaNetworkMismatchError` before
simulation, signing, or submission, with the conflicting values and a suggested
fix. Contract IDs do not encode a Stellar network, so copying a `C...` address
between Testnet and Mainnet requires updating all three configuration values.

## Mainnet readiness (manifest-pinned)

`packages/sdk/mainnet-artifacts.json` is the artifact manifest the repo commits.
`mainnet:ready` and `mainnet:verify` both load it and compare the live deployment
against it through the read-only client:

| manifest field   | compared against                                             |
| ---------------- | ------------------------------------------------------------ |
| `contractId`     | the contract the client is bound to                          |
| `networkPassphrase` | the passphrase the RPC reports (`getNetwork`)             |
| `wasmHash`       | the executable hash read from the contract ledger entry      |
| `tokenContract`  | `usdc` in the deployed `GlobalConfig` (the escrow SAC)        |

Any disagreement blocks, and a field that cannot be read at all blocks too — an
unverifiable field must never read as a pass. The report names the field and
prints a redacted value: passphrases become a short sha256 fingerprint, and
anything shaped like an `S...` secret key is redacted outright. The configured
passphrase and contract id are compared with the manifest before any RPC call,
so pointing `NETWORK_PASSPHRASE` at testnet fails instead of reporting a green
check against the wrong network.

```ts
import {
  assertDeploymentMatches,
  defaultMainnetReadinessInput,
  readLiveDeployment,
  runMainnetReadiness,
} from "@sub-rosa/sdk";

// Live: throws SubRosaDeploymentMismatchError naming every disagreeing field.
assertDeploymentMatches(manifest, await readLiveDeployment(client, server, contractId, fetchHash));

// Full report, or a replay of a recorded snapshot with no RPC at all:
const report = await runMainnetReadiness(
  defaultMainnetReadinessInput({ fixture: recordedSnapshot }),
);
```

Readiness never needs a secret key: the client is read-only and balance checks
take public keys (`OPERATOR_PUBLIC_KEY`, `KEEPER_PUBLIC_KEY`, `BIDDER_PUBLIC_KEY`).

## Dry-run resource budget

`evaluatePreflightBudget` turns one `evaluatePreflight` result into a typed
budget report. Fees stay in stroops (`bigint`), resource counters stay in their
own units, and every line carries `observed`, `threshold`, `headroom`, and a
stable `reason` code. `total_fee` is the assembled transaction fee, which already
contains the resource fee. A measurement the simulation did not return is `null`
with `measurement_missing`; a measured zero stays `0`. The function is pure and
never builds, signs, or submits a transaction.

```ts
import { evaluatePreflightBudget } from "@sub-rosa/sdk";

const preflight = await client.preflightCommit({
  roundId: 1,
  sealed: { commitment, ciphertext, auditorBlob, sealRound },
  escrow: 1_000_000n,
});

const budget = evaluatePreflightBudget(preflight, {
  totalFeeStroops: 30_000n,
  instructions: 200_000,
  readWriteEntries: 0,
});

budget.lines.find((line) => line.resource === "instructions");
// {
//   resource: "instructions",
//   unit: "instructions",
//   observed: 150000,
//   threshold: 200000,
//   headroom: 50000,
//   reason: "within_budget"
// }

budget.withinBudget; // false when any supplied threshold is exceeded
```

## Commands

```bash
pnpm mainnet:ready -- --strict                                      # live, read-only
pnpm mainnet:ready -- --fixture packages/sdk/fixtures/mainnet-readiness.json  # CI-safe
pnpm mainnet:verify                                                 # settlement proof + manifest
```

`--fixture` replays a recorded deployment through the same comparison with no
mainnet RPC, so CI can prove each mismatch field fails and a matching recording
passes.

### Comparing two rehearsal runs

`--compare` answers "which checks improved or regressed between two saved runs?" It evaluates both fixtures with the *current* readiness rules, matches checks by their stable `id`, and prints a report. It is fully offline: no RPC, no transaction, no signing key.

```bash
pnpm mainnet:ready -- --compare before.json after.json                       # text report
pnpm mainnet:ready -- --compare before.json after.json --json                # JSON report
pnpm mainnet:ready -- --compare before.json after.json --fail-on-regression  # exit 1 if worse
```

Each check lands in one bucket: **new blockers** (now blocking, was not), **resolutions** (severity went down), **new warnings** (now warning, previously passing), **missing evidence** (a check that ran before is absent, or a deployment field can no longer be read). Checks that exist only in the later run and pass are listed as informational. The later run is a **regression** when it has any new blocker, new warning or missing evidence. Output is sorted by check id, so reordering a fixture changes nothing and the report is identical on every machine.

Exit codes: `0` normally, `1` with `--fail-on-regression` when the later run is a regression, `2` when an input cannot be used (for example a fixture missing `tokenContract`, or `--compare` without two paths). Without `--compare`, `mainnet:ready` behaves exactly as before.

Try it with the recorded fixtures in `packages/sdk/fixtures/readiness-compare/`:

```text
$ pnpm mainnet:ready -- --compare packages/sdk/fixtures/readiness-compare/baseline.json packages/sdk/fixtures/readiness-compare/regressed.json
New blockers (2)
  - settled-round [pass -> block]: status Committed != Settled
  - wasm-hash [pass -> block]: Artifact wasm hash disagrees with the committed manifest: manifest 3539…30c7, deployment 0000…0000
Resolutions (0)
Missing evidence (0)
Unchanged checks: 8
Result: REGRESSION

## Estimating a round's simulation cost

`summarizePreflightCosts(results)` reduces the results of `evaluatePreflight` (create, commit, reveal, settle, ...) into one report, so you can size a whole round before running an integration demo. It is pure and offline.

```ts
import { summarizePreflightCosts } from "@sub-rosa/sdk";

const report = summarizePreflightCosts(results);
report.operations.reveal?.metrics.instructions.peak; // "3400000"
```

- **Per operation and overall:** `attempts`, `succeeded`, `failed`, and for each of `baseFee`, `resourceFee`, `instructions`, `readOnlyEntries`, `readWriteEntries` a `total`, a `peak`, and how many successful samples reported it (`samples`) or did not (`missing`). Repeated operations, such as several reveals, add up.
- **Base and resource fees stay separate**, exactly as the SDK reports them (`fee.transactionFee` and `fee.minResourceFee`). `combinedFee` is their plain sum over samples that reported both.
- **Missing estimates mark the group `incomplete`**, with `missingMetrics` naming what is absent. An operation with no successful sample is also incomplete: there is nothing to estimate from.
- **Failed operations are kept apart.** They are listed in `failures` with their kind, message and any partial estimate, and never enter a total or a peak, so a failed settle cannot look cheap.
- **Exact integers.** Totals are computed with `bigint` and reported as decimal strings, so the report is JSON-safe and nothing passes through a double. A `number` input that is not an exact non-negative integer (above `2^53 - 1`, fractional or negative) is refused with `PreflightCostInputError`; pass a `bigint` for large values.

Offline example (no RPC, no key):

```bash
pnpm --filter @sub-rosa/sdk exec tsx scripts/preflight-cost-example.ts
```

For the round in that script, the report includes:

```json
{
  "reveal": { "attempts": 3, "resourceFee": { "total": "125000", "peak": "44000" },
              "instructions": { "total": "6400000", "peak": "3400000", "samples": 2, "missing": 1 },
              "incomplete": true },
  "failures": [{ "index": 5, "operation": "settle", "kind": "contract_error",
                 "message": "Contract rejected call: reveal window still open", "estimates": { "baseFee": "100" } }],
  "combinedFee": { "total": "208500", "peak": "52100", "samples": 5, "missing": 0 },
  "incomplete": true
}
```

## Keeper status client

Multiple rounds can be loaded with bounded concurrency and duplicate round ids
are fetched once:

```ts
const outcomes = await client.getRounds([1, 2, 1, 3], {
  concurrency: 2,
  timeoutMs: 2500,
  signal,
});
// [fulfilled/rejected outcomes follow [1, 2, 1, 3] input order]
```

## Local release manifest check

`release-manifest:check` resolves declared `files`, `artifacts`, or `references`
entries under an explicit fixture directory and performs no network access:

```bash
pnpm --filter @sub-rosa/sdk release-manifest:check -- \
  --manifest ./release-manifest.json --fixture ./release-fixture
# ok
```

A mismatch is printed as `kind<TAB>portable/path<TAB>message` and exits 1;
usage errors exit 2.

`KeeperStatusClient` caps status response bodies at `MAX_STATUS_RESPONSE_BYTES`
(`1048576` bytes / 1 MiB, configurable via `maxResponseBytes`) before JSON
parsing, aborting oversized streams early and throwing
`StatusResponseTooLargeError` while preserving the configured `timeoutMs`.

### Round deadlines

`nextKeeperRoundDeadline` selects the commit or reveal deadline from one
`KeeperRoundStatusView` snapshot. Pass the current Unix time in seconds so the
result is deterministic. A deadline before that time is reported as `overdue`,
independently of `revealReady` (which reflects beacon readiness). The contract
still accepts a call at the deadline second, so that second is reported as a
`deadline` with `remainingSeconds: 0`:

```ts
import { nextKeeperRoundDeadline, type KeeperRoundStatusView } from "@sub-rosa/sdk";

function status(
  roundId: string,
  state: KeeperRoundStatusView["status"],
  commitDeadline: number | null,
  revealDeadline: number | null,
  revealReady = false,
): KeeperRoundStatusView {
  return {
    roundId, status: state, phase: state === "Open" ? "stale-open" : "complete",
    nextAction: "none", commitDeadline, revealDeadline, revealRound: null,
    revealReady, commitClosed: false, revealWindowOpen: false, voidableAfter: null,
    bidderCount: null, revealedCount: null, winner: null, winningValue: null,
    clearingRule: null, settlement: "none", lastKeeperAction: null, lastError: null,
    retryCount: 0, updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
const nowSeconds = 1_800_000_000;
const rounds: KeeperRoundStatusView[] = [
  status("17", "Open", nowSeconds + 90, nowSeconds + 900),
  status("18", "Revealing", nowSeconds - 5, nowSeconds - 1),
  status("19", "Settled", nowSeconds - 10, nowSeconds - 2),
];
const schedule = rounds.map((round) => {
  const deadline = nextKeeperRoundDeadline(round, nowSeconds);
  return deadline.kind === "deadline" || deadline.kind === "overdue"
    ? { roundId: round.roundId, kind: deadline.kind, phase: deadline.phase,
        remainingSeconds: deadline.remainingSeconds, revealReady: deadline.revealReady }
    : { roundId: round.roundId, kind: deadline.kind };
});
console.log(schedule);
// [{ roundId: "17", kind: "deadline", phase: "commit", remainingSeconds: 90, revealReady: false },
//  { roundId: "18", kind: "overdue", phase: "reveal", remainingSeconds: 0, revealReady: false },
//  { roundId: "19", kind: "terminal" }]
```

### Paginated receipt events

`createReceiptEventIterator` accepts a cursor-based page fetcher, deduplicates
overlapping records by their stable source ID, and sorts the normalized result
by ledger then ID. Identical repeats are counted; a repeated ID with a changed
payload or a cursor cycle throws. Call `cancel()` (or pass an `AbortSignal`) to
stop a pending fetch. A configured limit is reported in `summary` instead of
being presented as a complete result:

```ts
import { createReceiptEventIterator } from "@sub-rosa/sdk";

const pages = [
  { events: [{ id: "e1", ledger: 10, payload: "created" }],
    nextCursor: "page-2", hasMore: true },
  { events: [{ id: "e1", ledger: 10, payload: "created" },
      { id: "e2", ledger: 11, payload: "commit" }],
    nextCursor: null, hasMore: false },
];
let pageIndex = 0;
const events = createReceiptEventIterator(async () => pages[pageIndex++]!, {
  maxPages: 100,
  maxEvents: 5_000,
});

for await (const event of events) console.log(event.payload);
console.log(events.summary);
// created
// commit
// { complete: true, stopReason: null, pagesRead: 2, eventsRead: 3,
//   eventsYielded: 2, identicalDuplicates: 1 }
```

## Error diagnostics

Use `formatSubRosaError(error)` to map contract, preflight, configuration,
network, transaction, and transport errors to one stable public shape. Unknown
errors and unmapped contract codes fall back to `category: "unknown"`. The
original error chain stays available locally on the non-enumerable `cause`
property. Serialized output (`JSON.stringify` or `serializeDiagnostic`) only
contains allow-listed fields and redacts secret keys, URL credentials, and
authorization values.

Both client flows format errors the same way:

```ts
import {
  formatSubRosaError,
  serializeDiagnostic,
  SubRosaClient,
} from "@sub-rosa/sdk";

// Flow 1: preflight failures carry a diagnostic beside the typed error.
const preflight = await client.preflightSettle(1n);
if (!preflight.ok) {
  console.log(JSON.stringify(preflight.diagnostic, null, 2));
}

// Flow 2: thrown submission errors use the same formatter.
try {
  await client.settle(1n);
} catch (error) {
  const diagnostic = formatSubRosaError(error); // or client.formatError(error)
  console.log(JSON.stringify(serializeDiagnostic(diagnostic), null, 2));
}
```

Reproducible example with expected output:

```ts
import { formatSubRosaError, SubRosaPreflightError } from "@sub-rosa/sdk";

const error = new SubRosaPreflightError({
  kind: "contract_error",
  operation: "settle",
  message: "Contract rejected call: NotCleared",
  contractErrorCode: 17,
  contractErrorMessage: "NotCleared",
});

console.log(JSON.stringify(formatSubRosaError(error), null, 2));
```

```json
{
  "category": "contract_error",
  "code": "CONTRACT_NOT_CLEARED",
  "name": "SubRosaPreflightError",
  "message": "Contract rejected call: NotCleared",
  "retryable": true,
  "operation": "settle",
  "contractErrorCode": 17,
  "contractErrorMessage": "NotCleared"
}
```
