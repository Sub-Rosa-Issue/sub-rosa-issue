# @sub-rosa/web

Vite demo UI for Sub Rosa sealed rounds.

## Accessible settlement announcements

`SettlementCard` shows the public settlement state of the active round and keeps
a bounded visible history. It also renders a polite live region for screen
reader users. The transition model lives in
`src/lib/settlementTransitions.ts`, and `src/hooks/useDashboardData.ts` derives
only public fields from the live round snapshot.

The model is scoped by network and round. Duplicate refreshes are dropped, and
a change is announced only after two identical observations agree. Burst
updates coalesce to the last stable state. History is capped (default 10
entries) and messages are truncated (default 240 characters). Pause and resume
controls stop or restart live announcements without clearing the history.

### Reproducible example

```ts
import { SettlementTransitionModel } from "./src/lib/settlementTransitions";

const model = new SettlementTransitionModel();
const base = {
  network: "Test SDF Network ; September 2015",
  roundId: "42",
  bidderCount: 2,
  revealedCount: 0,
  winner: null,
  winningValue: null,
};

model.observe({ ...base, phase: "Open" });
// Round #42 on Test SDF Network ; September 2015: Open. 0/2 bids revealed.

model.observe({ ...base, phase: "Open" });
// null (duplicate refresh)

const revealing = { ...base, phase: "Revealing", revealedCount: 1 } as const;
model.observe(revealing); // null (unconfirmed)
model.observe(revealing);
// Round #42 on Test SDF Network ; September 2015 changed from Open to Revealing. 1/2 bids revealed.

const nextRound = { ...base, roundId: "43", phase: "Open" } as const;
model.observe(nextRound);
// Round changed to #43 on Test SDF Network ; September 2015: Open. 0/2 bids revealed.
```

Expected history after these calls: three entries, in newest-first order.

Tests: `pnpm --filter @sub-rosa/web test` covers initial load, duplicate
snapshots, burst updates, round changes, pause/resume, bounded history, and the
absence of hidden bidder fields. The web package typecheck is
`pnpm --filter @sub-rosa/web typecheck`.
