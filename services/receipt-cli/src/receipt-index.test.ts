import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkFingerprint, parseReceipt, serializeReceipt } from "@sub-rosa/sdk";
import {
  buildReceiptIndex,
  loadReceiptIndex,
  lookupReceiptIndex,
  writeReceiptIndex,
} from "./receipt-index.js";

const fixture = new URL("./fixtures/golden.json", import.meta.url);
const original = parseReceipt(readFileSync(fixture, "utf8"));

function inTempDir(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "sub-rosa-receipt-index-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("indexes same round independently for different networks and preserves duplicate files", () => {
  inTempDir((root) => {
    const sameRoundDifferentNetwork = {
      ...original,
      network: "Test SDF Future Network",
      networkFingerprint: networkFingerprint("Test SDF Future Network"),
    };
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "z.json"), serializeReceipt(original));
    writeFileSync(join(root, "nested", "copy.json"), serializeReceipt(original));
    writeFileSync(join(root, "other-network.json"), serializeReceipt(sameRoundDifferentNetwork));

    const result = buildReceiptIndex(root);
    assert.equal(result.index.entries.length, 2);
    const sameNetwork = result.index.entries.find(
      (entry) => entry.networkFingerprint === networkFingerprint(original.network),
    );
    assert.deepEqual(sameNetwork?.files, ["nested/copy.json", "z.json"]);
    assert.ok(
      result.index.entries.some(
        (entry) =>
          entry.networkFingerprint === networkFingerprint("Test SDF Future Network"),
      ),
    );
    const indexPath = writeReceiptIndex(root, result.index);
    const testnetLookup = lookupReceiptIndex(
      indexPath,
      loadReceiptIndex(indexPath),
      networkFingerprint(original.network),
      original.contractId,
      original.roundId,
    );
    assert.deepEqual(
      testnetLookup.files.map((file) => file.path),
      ["nested/copy.json", "z.json"],
    );
    const otherNetworkLookup = lookupReceiptIndex(
      indexPath,
      loadReceiptIndex(indexPath),
      networkFingerprint("Test SDF Future Network"),
      original.contractId,
      original.roundId,
    );
    assert.deepEqual(
      otherNetworkLookup.files.map((file) => file.path),
      ["other-network.json"],
    );
  });
});

test("normalizes equivalent decimal round identifiers into one group", () => {
  inTempDir((root) => {
    const padded = { ...original, roundId: `0${original.roundId}` };
    writeFileSync(join(root, "canonical.json"), serializeReceipt(original));
    writeFileSync(join(root, "padded.json"), serializeReceipt(padded));
    const result = buildReceiptIndex(root);
    assert.equal(result.index.entries.length, 1);
    assert.equal(result.index.entries[0]?.roundId, BigInt(original.roundId).toString());
    assert.equal(result.index.entries[0]?.files.length, 2);
  });
});

test("skips malformed receipts with a diagnostic", () => {
  inTempDir((root) => {
    writeFileSync(join(root, "broken.json"), "{not json");
    const result = buildReceiptIndex(root);
    assert.equal(result.index.entries.length, 0);
    assert.equal(result.diagnostics[0]?.path, "broken.json");
    assert.match(result.diagnostics[0]?.message ?? "", /cannot index receipt/);
  });
});

test("lookup reports moved references as stale", () => {
  inTempDir((root) => {
    writeFileSync(join(root, "receipt.json"), serializeReceipt(original));
    const built = buildReceiptIndex(root);
    const indexPath = writeReceiptIndex(root, built.index);
    const entry = built.index.entries[0]!;
    renameSync(join(root, "receipt.json"), join(root, "moved.json"));
    const result = lookupReceiptIndex(
      indexPath,
      loadReceiptIndex(indexPath),
      entry.networkFingerprint,
      entry.contractId,
      entry.roundId,
    );
    assert.deepEqual(result.files, []);
    assert.equal(result.stale[0]?.path, "receipt.json");
    assert.match(result.stale[0]?.message ?? "", /^STALE/);
  });
});

test("index ordering is deterministic regardless of file creation order", () => {
  inTempDir((root) => {
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    for (const name of ["b.json", "a.json"]) {
      writeFileSync(join(first, name), serializeReceipt(original));
    }
    for (const name of ["a.json", "b.json"]) {
      writeFileSync(join(second, name), serializeReceipt(original));
    }
    assert.deepEqual(buildReceiptIndex(first).index, buildReceiptIndex(second).index);
  });
});
