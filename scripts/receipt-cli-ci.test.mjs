// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(
  new URL("../.github/workflows/receipt-cli.yml", import.meta.url),
  "utf8",
);
const scripts = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).scripts;

test("receipt CLI CI runs receipt-cli:test and receipt-cli:typecheck as blocking steps in one job on every PR", () => {
  assert.match(workflow, /^  push:\n    branches: \[main\]$/m);
  assert.match(workflow, /^  pull_request:$/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);

  const job = workflow.match(/^  receipt-cli:\n([\s\S]*)$/m)?.[1];
  assert.ok(job, "receipt-cli job must exist");
  assert.doesNotMatch(job, /^  [a-z][\w-]*:/m, "checks must stay in the receipt-cli job");
  assert.doesNotMatch(job, /\bcontinue-on-error\s*:/, "checks must block on failure");
  assert.match(job, /^        run: pnpm install --frozen-lockfile --ignore-scripts$/m);

  /* Every action is pinned to a full commit SHA: a moving tag is a third party
     who can change what this job runs after it was reviewed. */
  const uses = job.match(/^\s*- uses: .*$/gm) ?? [];
  assert.ok(uses.length > 0, "job must use actions");
  for (const step of uses) {
    assert.match(step, /@[0-9a-f]{40}\b/, `action must be pinned to a commit SHA: ${step.trim()}`);
  }

  let previousStep = -1;
  for (const script of ["receipt-cli:test", "receipt-cli:typecheck"]) {
    assert.ok(scripts[script], `root script ${script} must exist`);
    const step = job.indexOf(`        run: pnpm ${script}\n`);
    assert.ok(step > previousStep, `${script} must run after the preceding check`);
    previousStep = step;
  }
});
