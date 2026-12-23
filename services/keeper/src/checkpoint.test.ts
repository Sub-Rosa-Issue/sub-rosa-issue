import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  loadKeeperCheckpoint,
  validateKeeperCheckpoint,
} from "./checkpoint.js";

const CONTRACT_ID = `C${"A".repeat(55)}`;
const valid = {
  version: 1,
  networkPassphrase: "Test SDF Network ; September 2015",
  contractId: CONTRACT_ID,
  nextRoundId: "7",
};

test("diagnoses truncated checkpoint JSON and preserves it", () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-checkpoint-"));
  const path = join(dir, "checkpoint.json");
  writeFileSync(path, '{"version":');
  try {
    const result = loadKeeperCheckpoint(path);
    assert.equal(result.kind, "invalid");
    if (result.kind === "invalid") assert.equal(result.diagnostics[0]?.field, "$");
    assert.equal(readFileSync(path, "utf8"), '{"version":');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects future schema versions and out-of-range progress", () => {
  const future = validateKeeperCheckpoint({ ...valid, version: 2 });
  assert.ok(future.diagnostics.some((issue) => issue.field === "version"));
  const invalidProgress = validateKeeperCheckpoint({ ...valid, nextRoundId: "18446744073709551616" });
  assert.ok(invalidProgress.diagnostics.some((issue) => issue.field === "nextRoundId"));
});

test("field diagnostics catch incompatible configuration", () => {
  const result = validateKeeperCheckpoint(valid, {
    networkPassphrase: "Public Global Stellar Network ; September 2015",
    contractId: `C${"B".repeat(55)}`,
  });
  assert.deepEqual(result.diagnostics.map((issue) => issue.field), [
    "networkPassphrase",
    "contractId",
  ]);
});

test("missing checkpoint is an explicit clean startup outcome", () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-checkpoint-"));
  try {
    assert.deepEqual(loadKeeperCheckpoint(join(dir, "absent.json")), { kind: "missing" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
