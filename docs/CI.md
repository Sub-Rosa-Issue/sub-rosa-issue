# CI and quality gates

This document describes automated checks for the web app and TypeScript
workspaces (`apps/*`, `packages/*`, and `services/*`).

## Root aggregate scripts

Run all maintained workspace unit tests or TypeScript typechecks from the
repository root in deterministic dependency order:

```bash
pnpm test              # runs test across all 12 JS/TS workspaces
pnpm typecheck         # runs typecheck across all 11 TypeScript workspaces
pnpm workspaces:check  # verifies every workspace is included in the root lists
pnpm workspaces:test   # runs unit tests for the aggregate runner
```

## Web checks

The `Web checks` workflow (`.github/workflows/web.yml`) runs on pushes to
`main` and on pull requests. Its single blocking job installs locked JS
dependencies without lifecycle scripts, then runs `pnpm web:test`,
`pnpm web:typecheck`, and `pnpm web:build` in order. Run the same three commands
locally to check `apps/web`; `node --test scripts/web-ci.test.mjs` verifies the
CI job configuration.

Toast keyboard behavior: when a toast is dismissed by keyboard (close button or
`Escape` while focus is inside the toast), focus returns to the action that
opened the toast; programmatic/auto-dismiss does not move focus when the user
has moved elsewhere.

The same job runs `pnpm snapshot:check` to require the committed contract
snapshot categories, while `web:test` checks the generated demo trace and its
agreement with the dashboard fixture. The contract job regenerates Rust test
snapshots and fails if tracked snapshots change or new snapshots appear. Run
`node --test scripts/snapshot-ci.test.mjs` to verify these CI gates.

## SDK checks

The `SDK checks` workflow (`.github/workflows/sdk.yml`) runs on pushes to
`main` and on pull requests. Its blocking job installs frozen pnpm dependencies
with lifecycle scripts disabled, then runs `pnpm sdk:test` and
`pnpm sdk:typecheck`. Run those two commands locally to check `packages/sdk`;
`node --test scripts/sdk-ci.test.mjs` verifies the CI job configuration.

## Appraisal API checks

The `Appraisal API checks` workflow (`.github/workflows/appraisal.yml`) runs on
pushes to `main` and on pull requests. Its single blocking job installs locked
JS dependencies without lifecycle scripts, then runs `pnpm appraisal:test` and
`pnpm appraisal:typecheck` in order. Run the same two commands locally to check
`services/appraisal-api`; `node --test scripts/appraisal-ci.test.mjs` verifies
the CI job configuration.

## Agent checks

The `Agent checks` workflow (`.github/workflows/agent.yml`) runs on pushes to
`main` and on pull requests. Its single blocking job installs locked JS
dependencies without lifecycle scripts, then runs `pnpm agent:test` and
`pnpm agent:typecheck` in order. Run the same two commands locally to check
`services/agent`; `node --test scripts/agent-ci.test.mjs` verifies the CI job
configuration.

## Drand tools checks

The `Drand tools checks` workflow (`.github/workflows/drand-tools.yml`) runs on
pushes to `main` and on every pull request. Its single blocking job installs
locked JS dependencies without lifecycle scripts, then runs
`pnpm drand-tools:test` and `pnpm drand-tools:typecheck` in order. Run the same
two commands locally to check `services/drand-tools`;
`node --test scripts/drand-tools-ci.test.mjs` verifies the CI job
configuration.

The typecheck step covers more than this service: `@sub-rosa/drand-tools`
imports `@sub-rosa/tlock`, so the gate also type-checks the tlock sources it
uses. That is deliberate — the parity test these tools exist for is only
meaningful while both sides still compile against each other.

## Keeper checks

The `Keeper checks` workflow (`.github/workflows/keeper.yml`) runs on pushes to
`main` and on every pull request. Its blocking `keeper` job installs locked JS
dependencies with `--frozen-lockfile --ignore-scripts` and runs
`pnpm keeper:test` and `pnpm keeper:typecheck` in order
(`node --test scripts/keeper-ci.test.mjs` verifies the workflow configuration).

## Tlock checks

The `Tlock checks` workflow (`.github/workflows/tlock.yml`) runs on pushes to
`main` and on pull requests. Its single blocking job installs locked JS
dependencies without lifecycle scripts, then runs `pnpm tlock:test` and
`pnpm tlock:typecheck` in order. Run the same two commands locally to check
`packages/tlock`; `node --test scripts/tlock-ci.test.mjs` verifies the CI job
configuration.

Repository-level GitHub Actions settings, including the approval policy for fork
pull request workflows, are recorded in
[GITHUB_ACTIONS_SECURITY.md](./GITHUB_ACTIONS_SECURITY.md).

## Direct time access guard

The `TypeScript coverage` workflow runs `pnpm time:guard:test` followed by
`pnpm time:guard` on pushes to `main` and on pull requests. The guard fails if
first-party code calls the clock or timer globals outside `@sub-rosa/time`.
Both commands are blocking CI steps and can be run locally from the root.

## Repository guards workflow

The root lockfile policy and the editor auto-run task guard are two separate
blocking jobs in `.github/workflows/repo-guards.yml`, one job per policy. A
failure names the rule that broke, and either job can be required in branch
protection without the other. Neither job uses `continue-on-error`.

Every action in that workflow is pinned to a full commit SHA
(`actions/checkout`, `pnpm/action-setup`, `actions/setup-node`), with the
release named in a trailing comment, instead of being left on a floating `v4`
tag. A tag can be moved to new code after review; a SHA cannot. The workflow
run therefore executes the commit that was reviewed, and bumping a pin is a
reviewed diff that shows which third-party code the next run will execute.

No step in either job executes anything the checkout asks for. Both guards are
Node-only: they run two read-only git commands (`git rev-parse --show-toplevel`
and `git ls-files -z`), read the files they audit with the filesystem API and
import no workspace package. Neither job installs dependencies, so no
`postinstall` script, task or workspace command runs in them.

## Root lockfile policy

`pnpm` is the only installer this workspace supports, and exactly one root
lockfile may be tracked: the one owned by the package manager named in
`package.json` `packageManager` (`pnpm@10.13.1` → `pnpm-lock.yaml`). A second
root lockfile (`package-lock.json`, `yarn.lock`, `bun.lock`, `bun.lockb`)
resolves a second dependency graph for the same commit, so CI, a contributor's
machine and any publish step can install different trees.

This policy is its own blocking job, `root-lockfile-policy`, in
`.github/workflows/repo-guards.yml`. It reads the tracked file set with
`git ls-files`, so an ignored lockfile on a laptop cannot fail CI and a
force-added one cannot hide.

### Run locally

```bash
pnpm lockfile:test   # unit tests for the checker
pnpm lockfile:check  # audits the tracked root lockfile
```

Checker source: `scripts/check-root-lockfile.mjs` (tests in
`scripts/check-root-lockfile.test.mjs`). `.gitignore` ignores npm, yarn and Bun
lockfiles at the root; the job fails when one is tracked anyway, when no root
lockfile is tracked, and when `packageManager` names an unsupported installer.

## Editor auto-run task guard

A tracked `.vscode/tasks.json` with `"runOn": "folderOpen"` makes opening the
repository execute a task before anyone reads it. VS Code applies the same
trigger to the task manifests of the folders listed by a multi-root workspace,
so the guard scans every tracked `.vscode/tasks.json` — at the root or in a
nested workspace folder — and every tracked `*.code-workspace` file.

Both formats are JSONC, so the guard tokenizes each manifest instead of matching
a single line: comments, trailing commas, and a trigger split across lines
(`"runOn":` on one line, `"folderOpen"` on the next) are all detected. A
manifest that cannot be tokenized is a finding: the guard fails closed rather
than clearing a file it could not read.

This is its own blocking job, `editor-auto-run-tasks`, in
`.github/workflows/repo-guards.yml` — separate from the lockfile policy, so a
failure names the policy that broke.

### Run locally

```bash
pnpm vscode-tasks:test   # unit tests, including JSONC and nested fixtures
pnpm vscode-tasks:check  # scans the tracked manifests in this repository
```

### Nothing in an inspected manifest is executed

The guard reads manifests; it never runs them. It lists tracked paths with
`git ls-files`, reads each manifest as text and tokenizes it in memory. A task's
`command`, `args`, `shell`, `dependsOn`, `env` and `${input:...}` values are
never resolved, expanded, passed to a shell or echoed. A finding is the manifest
path, the line number and a fixed sentence — the code a manifest carries may
hold secrets, and the point of the rule is that nobody runs it.

The CI job that runs the guard installs no dependencies and executes no
repository script other than `scripts/check-vscode-tasks.mjs` and its test file,
both of which are tracked and reviewed like any other file the job runs.

## Test coverage gate

The repository enforces a minimum **aggregate line coverage** threshold for
TypeScript packages and services that ship unit tests.

| Setting | Location | Default |
| --- | --- | --- |
| Threshold | `coverage.config.json` → `lineThresholdPercent` | `70` |
| Workspaces | `coverage.config.json` → `workspaces` | SDK, tlock, bindings, keeper, agent, appraisal-api, receipt-cli, auction-template |

### How coverage is computed

1. Each configured workspace runs its existing `test` script under the Node.js
   test runner with `--experimental-test-coverage`.
2. Coverage is collected via the machine-readable **lcov** reporter (not the
   human TAP/spec summary table).
3. Test files (`*.test.ts`) are excluded; every non-test file under `src/` is
   included. Files never loaded by tests still contribute their source lines as
   **uncovered**.
4. The script prints per-workspace covered/total line counts and a **weighted**
   aggregate: `sum(covered) / sum(total)` across all configured workspaces.
5. The runner writes a compact coverage summary artifact (`coverage/coverage-summary.md` and `coverage/coverage-summary.json`) and appends the Markdown table to `GITHUB_STEP_SUMMARY` when present.
6. CI fails when the weighted aggregate drops below `lineThresholdPercent`.

Runner unit tests live in `scripts/run-ts-coverage.test.mjs`
(`node --test scripts/run-ts-coverage.test.mjs`).

### Run locally

```bash
pnpm install
pnpm coverage:test
```

### CI workflow

GitHub Actions workflow: `.github/workflows/coverage.yml`

It runs on pushes and pull requests to `main`, prints the coverage summary to
the job log, and fails the check when the threshold is not met.

### Changing the threshold

Update `lineThresholdPercent` in `coverage.config.json` and mention the change
in the PR. The default is calibrated against the **weighted** covered/total
ratio after including unexecuted `src/` files. Lower the threshold only when
the existing codebase cannot meet a higher bar yet; prefer adding tests instead
of weakening the gate.

## pnpm version manifest check

CI fails if any GitHub Actions workflow's `pnpm/action-setup` step declares
a different pnpm version than the root `package.json` `packageManager` field
(currently `pnpm@10.13.1`). This keeps every workflow on the exact pnpm
version developers and the committed lockfile use.

### Run locally

```bash
pnpm ci:pnpm-version:test   # unit tests for the checker itself
pnpm ci:pnpm-version:check  # scans .github/workflows/*.yml
```

Checker source: `scripts/check-pnpm-version.mjs` (tests in
`scripts/check-pnpm-version.test.mjs`).

### CI workflow

Wired into `.github/workflows/coverage.yml` (Node-only, runs on every push
and pull request to `main`).

### Changing the pnpm version

Bump `packageManager` in `package.json` and every `pnpm/action-setup`
`version:` in `.github/workflows/*.yml` together in the same PR; the check
fails loudly if they drift apart.

## Bindings worktree cleanliness gate

After `pnpm bindings:check` regenerates the round contract's TypeScript
bindings, CI runs `git diff --exit-code` so any unexpected drift in a
tracked, generated file is visible and blocking, not just the specific
`index.ts` comparison `bindings:check` already does on its own.

### CI workflow

`.github/workflows/bindings-check.yml`, immediately after the
"Check generated bindings are up to date" step.

### Run locally

```bash
pnpm bindings:check
git diff --exit-code
```

## Bindings check

GitHub Actions workflow: `.github/workflows/bindings-check.yml`

Generated contract bindings are built with Stellar CLI **22.8.2**. That is the
latest stable 22.x release on crates.io, and it is the newest CLI that still
supports this repo's `soroban-sdk` 22 (`Cargo.lock` resolves 22.0.11).
`stellar-cli` 23.0.0 and newer depend on `soroban-sdk` 23, so they are not
used for this contract.

CI installs that release with:

```bash
cargo install stellar-cli --version 22.8.2 --locked
stellar --version
```

`stellar --version` runs before `pnpm bindings:check`. The pin, `--locked`, and
print order are asserted by:

```bash
node --test scripts/check-bindings-cli.test.mjs
```

## Rust dependency advisory audit

Rust dependencies in the committed `Cargo.lock` are audited against the RustSec
Advisory Database using pinned `cargo-audit` **0.21.2** and root `audit.toml`:

```bash
cargo install cargo-audit --version 0.21.2 --locked
cargo audit --locked --deny warnings
```

`audit.toml` keeps `ignore = []` and `deny = ["warnings"]` so known vulnerable
or yanked advisories block CI. To validate the lockfile checksums and audit
policy locally:

```bash
pnpm rust:audit:test
pnpm rust:audit:check
```

## Pinned Rust toolchain check

`rust-toolchain.toml` pins an explicit Rust version (`1.85.0` with target
`wasm32v1-none`), and both contract workflows (`.github/workflows/contract.yml`
and `.github/workflows/bindings-check.yml`) must use that exact version instead
of a moving `stable` reference:

```bash
pnpm ci:rust-toolchain:test
pnpm ci:rust-toolchain:check
```

Checker source: `scripts/check-rust-toolchain.mjs` (tests in
`scripts/check-rust-toolchain.test.mjs`).

## Web test discovery

`pnpm --filter @sub-rosa/web test` discovers `*.test.ts` and `*.test.tsx` files in the web workspace in path order. Files that use `mock.module()` run in separate Node processes with module mocking enabled. New web tests do not require a package script change.
