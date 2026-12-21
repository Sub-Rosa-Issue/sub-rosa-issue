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

## Commands

```bash
pnpm mainnet:ready -- --strict                                      # live, read-only
pnpm mainnet:ready -- --fixture packages/sdk/fixtures/mainnet-readiness.json  # CI-safe
pnpm mainnet:verify                                                 # settlement proof + manifest
```

`--fixture` replays a recorded deployment through the same comparison with no
mainnet RPC, so CI can prove each mismatch field fails and a matching recording
passes.

## Keeper status client

`KeeperStatusClient` caps status response bodies at `MAX_STATUS_RESPONSE_BYTES`
(`1048576` bytes / 1 MiB, configurable via `maxResponseBytes`) before JSON
parsing, aborting oversized streams early and throwing
`StatusResponseTooLargeError` while preserving the configured `timeoutMs`.

### Round deadlines

`nextKeeperRoundDeadline` selects the commit or reveal deadline from one
`KeeperRoundStatusView` snapshot. Pass the current Unix time in seconds so the
result is deterministic; a deadline at or before that time is reported as
`overdue`, independently of `revealReady` (which reflects beacon readiness):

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
