// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadMainnetManifest, loadMainnetReadinessFixture } from "./mainnet-manifest.js";
import {
  formatReadinessReport,
  type MainnetReadinessFixture,
  type MainnetReadinessReport,
  type ReadinessCheck,
} from "./mainnet-readiness.js";
import {
  ReadinessDiffError,
  compareReadinessFixtures,
  diffReadinessReports,
  evaluateReadinessFixture,
  formatReadinessDiff,
  formatReadinessDiffJson,
} from "./readiness-diff.js";

const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = resolve(sdkRoot, "fixtures/readiness-compare");
const manifest = loadMainnetManifest().manifest;
const load = (name: string): MainnetReadinessFixture =>
  loadMainnetReadinessFixture(resolve(dir, name)).fixture;

function report(checks: ReadinessCheck[], extra: Partial<MainnetReadinessReport> = {}): MainnetReadinessReport {
  return {
    mode: "fixture",
    checks,
    passCount: checks.filter((c) => c.status === "pass").length,
    warnCount: checks.filter((c) => c.status === "warn").length,
    blockCount: checks.filter((c) => c.status === "block").length,
    ...extra,
  };
}
const chk = (id: string, status: ReadinessCheck["status"], message = id): ReadinessCheck => ({
  id,
  label: `Label ${id}`,
  status,
  message,
});

describe("diffReadinessReports", () => {
  it("classifies new blockers, resolutions, warnings and missing evidence by id", () => {
    const before = report([
      chk("a", "pass"),
      chk("b", "block"),
      chk("c", "warn"),
      chk("d", "pass"),
      chk("gone", "pass"),
    ]);
    const after = report([
      chk("a", "block"), // pass -> block
      chk("b", "pass"), // block -> pass
      chk("c", "pass"), // warn -> pass
      chk("d", "warn"), // pass -> warn
      chk("fresh-block", "block"),
      chk("fresh-warn", "warn"),
      chk("fresh-pass", "pass"),
    ]);
    const diff = diffReadinessReports(before, after);

    assert.deepEqual(diff.newBlockers.map((c) => c.id), ["a", "fresh-block"]);
    assert.deepEqual(diff.resolutions.map((c) => c.id), ["b", "c"]);
    assert.deepEqual(diff.newWarnings.map((c) => c.id), ["d", "fresh-warn"]);
    assert.deepEqual(diff.newChecks.map((c) => c.id), ["fresh-pass"]);
    assert.deepEqual(diff.missingEvidence.map((m) => [m.id, m.kind]), [["gone", "check-missing"]]);
    assert.equal(diff.regression, true);
  });

  it("is insensitive to the order of checks", () => {
    const checks = [chk("a", "pass"), chk("b", "block"), chk("c", "warn")];
    const a = diffReadinessReports(report(checks), report([...checks].reverse()));
    assert.equal(a.regression, false);
    assert.equal(a.unchangedCount, 3);
  });

  it("only improvements is not a regression", () => {
    const diff = diffReadinessReports(
      report([chk("a", "block"), chk("b", "warn")]),
      report([chk("a", "pass"), chk("b", "pass")]),
    );
    assert.equal(diff.regression, false);
    assert.equal(diff.resolutions.length, 2);
  });

  it("flags a deployment field that stopped being readable", () => {
    const unreadable = (field: "wasmHash") => ({
      fields: [],
      mismatched: [],
      unreadable: [{ field, label: "Artifact wasm hash", expected: "x", actual: null, ok: false, unreadable: true }],
      matched: false,
      mismatchedFieldNames: field,
    });
    const diff = diffReadinessReports(
      report([chk("wasm-hash", "pass")]),
      report([chk("wasm-hash", "block")], { deployment: unreadable("wasmHash") }),
    );
    assert.deepEqual(diff.missingEvidence.map((m) => [m.id, m.kind]), [
      ["deployment.wasmHash", "field-unreadable"],
    ]);
    // Already unreadable before is not newly missing.
    const same = diffReadinessReports(
      report([chk("wasm-hash", "block")], { deployment: unreadable("wasmHash") }),
      report([chk("wasm-hash", "block")], { deployment: unreadable("wasmHash") }),
    );
    assert.equal(same.missingEvidence.length, 0);
  });

  it("refuses ambiguous input with a repeated check id", () => {
    assert.throws(
      () => diffReadinessReports(report([chk("a", "pass"), chk("a", "block")]), report([])),
      ReadinessDiffError,
    );
  });
});

describe("compareReadinessFixtures", () => {
  it("identical fixtures: no change", async () => {
    const diff = await compareReadinessFixtures(manifest, load("baseline.json"), load("baseline.json"));
    assert.equal(diff.regression, false);
    assert.equal(diff.newBlockers.length + diff.resolutions.length + diff.newWarnings.length, 0);
    assert.equal(diff.unchangedCount, diff.before.passCount);
  });

  it("reordered fixtures: byte-identical report to the identical case", async () => {
    const same = await compareReadinessFixtures(manifest, load("baseline.json"), load("baseline.json"));
    const reordered = await compareReadinessFixtures(manifest, load("baseline.json"), load("reordered.json"));
    assert.equal(formatReadinessDiffJson(reordered), formatReadinessDiffJson(same));
  });

  it("regressed fixture: names the new blockers and the later run is a regression", async () => {
    const diff = await compareReadinessFixtures(manifest, load("baseline.json"), load("regressed.json"));
    assert.deepEqual(diff.newBlockers.map((c) => c.id), ["settled-round", "wasm-hash"]);
    assert.equal(diff.regression, true);

    const recovery = await compareReadinessFixtures(manifest, load("regressed.json"), load("baseline.json"));
    assert.deepEqual(recovery.resolutions.map((c) => c.id), ["settled-round", "wasm-hash"]);
    assert.equal(recovery.regression, false);
  });

  it("text and JSON output are deterministic", async () => {
    const run = () => compareReadinessFixtures(manifest, load("baseline.json"), load("regressed.json"));
    const [a, b] = [await run(), await run()];
    assert.equal(formatReadinessDiff(a), formatReadinessDiff(b));
    assert.equal(formatReadinessDiffJson(a), formatReadinessDiffJson(b));
    assert.deepEqual(JSON.parse(formatReadinessDiffJson(a)), JSON.parse(JSON.stringify(a)));
    assert.match(formatReadinessDiff(a), /Result: REGRESSION$/);
  });

  it("never touches the network", async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("network is not allowed in offline compare");
    }) as typeof fetch;
    try {
      await compareReadinessFixtures(manifest, load("baseline.json"), load("regressed.json"));
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(calls, 0);
  });
});

describe("single-run interface stays compatible", () => {
  it("evaluating one fixture still yields the same shape and report text", async () => {
    const single = await evaluateReadinessFixture(manifest, load("baseline.json"));
    assert.equal(single.mode, "fixture");
    assert.equal(single.blockCount, 0);
    assert.match(formatReadinessReport(single), /Summary: \d+ pass, 0 warn, 0 block/);
  });
});

describe("mainnet-ready --compare", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/mainnet-ready.ts", "--compare", ...args], {
      cwd: sdkRoot,
      encoding: "utf8",
    });
  const f = (name: string) => `fixtures/readiness-compare/${name}`;

  it("exits 0 for a regression unless --fail-on-regression is given", () => {
    const plain = run(f("baseline.json"), f("regressed.json"));
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /Result: REGRESSION/);

    const strict = run(f("baseline.json"), f("regressed.json"), "--fail-on-regression");
    assert.equal(strict.status, 1);
  });

  it("prints JSON only on stdout with --json", () => {
    const result = run(f("baseline.json"), f("reordered.json"), "--json");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).regression, false);
  });

  it("exits 2 for an incomplete fixture and for missing arguments", () => {
    const incomplete = run(f("baseline.json"), f("incomplete.json"));
    assert.equal(incomplete.status, 2);
    assert.match(incomplete.stderr + incomplete.stdout, /tokenContract/);

    const missing = run(f("baseline.json"));
    assert.equal(missing.status, 2);
  });
});
