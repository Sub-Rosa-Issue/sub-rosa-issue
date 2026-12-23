# Keeper checkpoint preflight

Watch mode validates a saved checkpoint before opening a watch session. The
checkpoint is read-only to the keeper; an invalid checkpoint is never rewritten.
Set `KEEPER_CHECKPOINT_PATH` to select another file. Version 1 contains the
network passphrase, contract ID, and positive `nextRoundId` cursor.

```sh
KEEPER_CHECKPOINT_PATH=keeper-checkpoint.json \
  pnpm --filter @sub-rosa/keeper watch -- --preflight
```

With no file, expected output is:

```text
No checkpoint found at keeper-checkpoint.json; watch can start cleanly.
```

For an existing checkpoint, set `ROUND_CONTRACT_ID` to the intended contract;
preflight compares both contract and network before it reports compatibility.
Without that value it reports the schema status but exits non-zero because the
checkpoint context could not be fully checked.

An incompatible field is reported by name (for example
`- nextRoundId: must be between 1 and the u64 maximum`). Correct the source
checkpoint and rerun preflight; watch mode stops before doing work when
validation fails.
