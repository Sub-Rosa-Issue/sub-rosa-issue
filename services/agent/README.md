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
