import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateReleaseManifest } from "./mainnet-manifest.js";

test("release manifest validates missing, duplicate, unexpected and complete fixtures", () => {
  const root = mkdtempSync(join(tmpdir(), "release-manifest-"));
  writeFileSync(join(root, "a.txt"), "a");
  writeFileSync(join(root, "extra.txt"), "extra");
  const result = validateReleaseManifest({ files: ["a.txt", "a.txt", "missing.txt"] }, root);
  assert.deepEqual(
    result.diagnostics.map(({ kind }) => kind).sort(),
    ["duplicate", "missing", "unexpected"].sort(),
  );

  const complete = mkdtempSync(join(tmpdir(), "release-manifest-"));
  writeFileSync(join(complete, "a.txt"), "a");
  assert.equal(validateReleaseManifest({ files: ["a.txt"] }, complete).ok, true);
});

test("release manifest refuses traversal outside fixture root", () => {
  const root = mkdtempSync(join(tmpdir(), "release-manifest-"));
  mkdirSync(join(root, "fixture"));
  const result = validateReleaseManifest({ files: ["../outside.txt"] }, join(root, "fixture"));
  assert.equal(result.diagnostics[0]?.kind, "out_of_root");
});
