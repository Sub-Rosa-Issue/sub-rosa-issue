# Mainnet readiness evidence

Readiness requirements have stable IDs and report evidence as `present`,
`absent`, `invalid`, `blocked`, or `not_checked`. Use `--explain` to print
requirements and prerequisite relationships without configuration values:

```sh
pnpm mainnet:ready -- --explain
```

Example output from `--dry-run --explain`:

```text
Mainnet readiness evidence (configuration values omitted)
Mode: dry-run

[PRESENT] network-passphrase: Expected Stellar network
[PRESENT] rpc-url: Reachable Soroban RPC endpoint
[NOT_CHECKED] rpc-reachable: Live Soroban RPC health check; requires rpc-url
[PRESENT] contract-id: Round contract identifier
[NOT_CHECKED] wasm-hash: On-chain contract WASM hash; requires rpc-reachable, contract-id
[NOT_CHECKED] settled-round: Settled round proof; requires rpc-reachable, contract-id
...
Summary: 3 pass, 3 warn, 0 block
```

The explanation mode uses the same readiness result and exit status as the
normal report; it does not print private configuration values.
