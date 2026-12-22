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
