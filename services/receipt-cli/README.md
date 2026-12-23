# Receipt index

The receipt CLI can build a bounded local index (maximum 10,000 JSON files,
25,000 directory entries, depth 8, and 5 MiB per receipt). Only receipts that pass the SDK's offline
validator are indexed. Paths are relative to the indexed directory and sorted;
duplicate exports are retained as separate file references.

```sh
pnpm --filter @sub-rosa/receipt-cli receipt index ./saved-receipts
pnpm --filter @sub-rosa/receipt-cli receipt lookup \
  ./saved-receipts/.receipt-index.json <network-fingerprint> <contract-id> 42
```

For two valid files `round-a.json` and `archive/round-a-copy.json` with the
same network, contract, and round 42, the index contains:

```json
{
  "version": 1,
  "entries": [
    {
      "network": "Test SDF Network ; September 2015",
      "networkFingerprint": "<sha256-of-network-passphrase>",
      "contractId": "C...",
      "roundId": "42",
      "files": ["archive/round-a-copy.json", "round-a.json"]
    }
  ]
}
```

Lookup prints each matching relative path. If an indexed file was moved or
changed, it prints `STALE ...: <path>` on stderr and exits with status 2. Invalid
or malformed receipts are reported while indexing and omitted from the index.
The index is still written, and indexing exits non-zero when any file is
skipped.
