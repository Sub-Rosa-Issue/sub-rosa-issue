# Sub Rosa Web Dashboard

## Shareable round links

Use the dashboard hash with only public identifiers:

```text
#/dashboard?round=42&network=Test%20SDF%20Network%20%3B%20September%202015&contract=C...
```

Example reload/back behavior: opening round `42`, selecting `bidder-progress`, then opening round `43` preserves the context per round. A reload restores `bidder-progress`; if it is unavailable, the dashboard falls back to `round-status`.

Recent-round history is browser-local and stores only round IDs, section names, and optional focus IDs. It does not store bidder or settlement payloads.
