// Copyright (c) 2026 Sub Rosa contributors
// Receipt verification tests with golden and tampered fixtures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { verifyReceipt, parseReceipt, serializeReceipt } from "@sub-rosa/sdk";
import { MAX_RECEIPT_INPUT_BYTES } from "./input-limit.js";
import { buildJsonOutput } from "./json-output.js";

const DIR = dirname(fileURLToPath(import.meta.url));

function loadFixture(name: string) {
  const path = resolve(DIR, "fixtures", name);
  return parseReceipt(readFileSync(path, "utf-8"));
}

test("golden fixture passes verification", () => {
  const receipt = loadFixture("golden.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, true);
  assert.equal(result.computedWinner.address, receipt.winner);
  assert.equal(result.computedWinner.value?.toString(), receipt.winningValue);
});

// ── Ordered on-chain event verification (issue #379) ─────────────────────

test("receipt missing the settle event fails verification", () => {
  const receipt = loadFixture("tampered-events.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  const missing = result.issues.filter((i) => i.code === "missing_events_required");
  assert.equal(missing.length, 1);
  assert.match(missing[0].message, /"settled"/);
});

test("reordered events fail verification", () => {
  // Take the golden log and move "cleared" before "commit" — a sequence the
  // ledger cannot produce.
  const receipt = loadFixture("golden.json");
  const commitIdx = receipt.events.findIndex((e) => e.name === "commit");
  const clearedIdx = receipt.events.findIndex((e) => e.name === "cleared");
  const tmp = receipt.events[commitIdx];
  receipt.events[commitIdx] = receipt.events[clearedIdx];
  receipt.events[clearedIdx] = tmp;
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.code === "event_not_in_ledger_order"));
});

test("a receipt from another contract fails verification", () => {
  const receipt = loadFixture("golden.json");
  const result = verifyReceipt(receipt, {
    expectedContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  });
  assert.equal(result.valid, false);
  const mismatch = result.issues.filter((i) => i.code === "event_contract_mismatch");
  assert.equal(mismatch.length, 1);
});

test("a receipt from another network fails verification", () => {
  const receipt = loadFixture("golden.json");
  const result = verifyReceipt(receipt, {
    expectedNetworkPassphrase: "Main SDF Network ; March 2025",
  });
  assert.equal(result.valid, false);
  const mismatch = result.issues.filter((i) => i.code === "event_network_mismatch");
  assert.equal(mismatch.length, 1);
});

test("duplicate settle events fail verification", () => {
  const receipt = loadFixture("golden.json");
  const settled = receipt.events.find((e) => e.name === "settled");
  assert.ok(settled, "golden fixture must contain a settled event");
  receipt.events.push({ ...settled, ledger: 999999 });
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  const dup = result.issues.filter((i) => i.code === "duplicate_settle_event");
  assert.equal(dup.length, 1);
});

test("events still verify without any caller-supplied context", () => {
  // The event checks are offline and context-free by default; contract id and
  // network pinning only activate when the caller passes them.
  const receipt = loadFixture("golden.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, true);
  assert.deepEqual(result.issues, []);
});

test("tampered winner: wrong winner address fails", () => {
  const receipt = loadFixture("tampered-winner.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  const winnerIssues = result.issues.filter((i) => i.code === "winner_mismatch");
  assert.equal(winnerIssues.length, 1);
  assert.match(winnerIssues[0].message, /computed winner is/);
});

test("tampered values: swapped values cause commitment mismatch", () => {
  const receipt = loadFixture("tampered-values.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  // GA4 committed commitment(100, aa) but receipt says revealedValue=250.
  // GB5 committed commitment(250, bb) but receipt says revealedValue=100.
  // Both fail the binding check.
  const cmtIssues = result.issues.filter((i) => i.code === "commitment_mismatch");
  assert.equal(cmtIssues.length, 2);
});

test("tampered commitment: tampered commitment hash fails binding check", () => {
  const receipt = loadFixture("tampered-commitment.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  const cmtIssues = result.issues.filter((i) => i.code === "commitment_mismatch");
  assert.equal(cmtIssues.length, 1);
  assert.ok(cmtIssues[0].path?.includes("GA4GN"));
});

test("tampered network: wrong network passphrase fails via fingerprint mismatch", () => {
  // The fixture has a mainnet passphrase but a testnet networkFingerprint —
  // the verifier detects this without any caller-supplied context.
  const receipt = loadFixture("tampered-network.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.code === "network_mismatch"));
});

test("invalid clearing rule fails", () => {
  const receipt = loadFixture("golden.json");
  (receipt as any).clearingRule = "InvalidRule";
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.code === "invalid_clearing_rule"));
});

test("duplicate bidder fails", () => {
  const receipt = loadFixture("golden.json");
  receipt.bidders.push(receipt.bidders[0]);
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.code === "duplicate_bidder"));
});

test("unsupported version fails", () => {
  const receipt = loadFixture("golden.json");
  (receipt as any).version = 99;
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.code === "unsupported_version"));
});

test("tampered order: reordered bidders with tied values changes computed winner", () => {
  // Two bidders both revealed 300 (tied). For HighestBid with equal values,
  // the first in the bidders array wins. The fixture tampered the order so
  // that GB5HN appears before GA4GN, but the declared winner is still GA4GN
  // (the original first). This causes winner_mismatch.
  const receipt = loadFixture("tampered-order.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  const orderIssues = result.issues.filter((i) => i.code === "winner_mismatch");
  assert.equal(orderIssues.length, 1);
  assert.match(orderIssues[0].message, /computed winner is/);
});

test("testnet proof fixture passes verification", () => {
  const receipt = loadFixture("testnet-proof.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, true);
  assert.equal(result.computedWinner.address, receipt.winner);
  assert.equal(result.computedWinner.value?.toString(), receipt.winningValue);
});

test("tampered evidence: invalid hex in ciphertext fails", () => {
  const receipt = loadFixture("tampered-evidence.json");
  const result = verifyReceipt(receipt);
  assert.equal(result.valid, false);
  const evidenceIssues = result.issues.filter((i) => i.code === "invalid_evidence_hex");
  assert.equal(evidenceIssues.length, 1);
  assert.ok(evidenceIssues[0].path?.includes("GA4GN"));
});

test("JSON mode: valid receipt produces stable output shape", () => {
  const receipt = loadFixture("golden.json");
  const result = verifyReceipt(receipt);
  const out = buildJsonOutput(receipt, result, null);
  assert.equal(out.valid, true);
  assert.equal(typeof out.receiptId, "string");
  assert.equal(out.receiptId!.length, 64);
  assert.equal(out.roundId, receipt.roundId);
  assert.equal(typeof out.checkedAt, "string");
  assert.ok(out.checkedAt.endsWith("Z"));
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.warnings, []);
});

test("JSON mode: invalid receipt includes error codes in errors array", () => {
  const receipt = loadFixture("tampered-winner.json");
  const result = verifyReceipt(receipt);
  const out = buildJsonOutput(receipt, result, null);
  assert.equal(out.valid, false);
  // Fail closed: an invalid receipt must not expose a receipt identity.
  assert.equal(out.receiptId, null);
  assert.equal(out.roundId, null);
  assert.ok(out.errors.some((e) => e.code === "winner_mismatch"));
  assert.equal(out.warnings.length, 0);
});

test("JSON mode: event errors surface in the errors array", () => {
  const receipt = loadFixture("tampered-events.json");
  const result = verifyReceipt(receipt);
  const out = buildJsonOutput(receipt, result, null);
  assert.equal(out.valid, false);
  assert.ok(out.errors.some((e) => e.code === "missing_events_required"));
});

test("JSON mode: malformed input produces parse_error with null ids", () => {
  const out = buildJsonOutput(null, null, {
    code: "parse_error",
    message: "SyntaxError: Unexpected token < in JSON",
  });
  assert.equal(out.valid, false);
  assert.equal(out.receiptId, null);
  assert.equal(out.roundId, null);
  assert.equal(typeof out.checkedAt, "string");
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].code, "parse_error");
  assert.ok(out.errors[0].message.includes("SyntaxError"));
  assert.deepEqual(out.warnings, []);
});

test("CLI: existing receipt verification without the new flag still passes", () => {
  const receiptPath = resolve(DIR, "fixtures", "golden.json");
  const stdout = execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath}`, { encoding: "utf8" });
  assert.match(stdout, /Verification: PASS/);
});

test("CLI: timeline supports text and JSON for verified receipts", () => {
  const receiptPath = resolve(DIR, "fixtures", "golden.json");
  const cliPath = resolve(DIR, "index.ts");
  const text = spawnSync(
    process.execPath,
    ["--import", "tsx", cliPath, "timeline", receiptPath],
    { encoding: "utf8" },
  );
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Round 1 \(Settled\)/);
  assert.match(text.stdout, /Events: \d+/);
  assert.match(text.stdout, /Ledger span: \d+-\d+/);

  const json = spawnSync(
    process.execPath,
    ["--import", "tsx", cliPath, "timeline", receiptPath, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(json.status, 0, json.stderr);
  const timeline = JSON.parse(json.stdout) as {
    eventCount: number;
    phases: Array<{ phase: string; ledgers: Array<{ events: string[] }> }>;
  };
  assert.ok(timeline.eventCount > 0);
  const serializedTimeline = JSON.stringify(timeline);
  assert.doesNotMatch(serializedTimeline, /nonce|ciphertext|auditorBlob|revealedValue|commitment/i);
});

test("CLI: rejected receipt evidence emits no timeline output", () => {
  const receiptPath = resolve(DIR, "fixtures", "tampered-events.json");
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", resolve(DIR, "index.ts"), "timeline", receiptPath, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /refusing to emit timeline/);
});

test("CLI: --verify-artifact-checksum with matching checksum passes", () => {
  const artifactPath = resolve(DIR, "temp-artifact-match.txt");
  const content = "hello-world-artifact";
  writeFileSync(artifactPath, content, "utf8");
  const hash = createHash("sha256").update(content).digest("hex");

  const receipt = loadFixture("golden.json");
  receipt.artifactChecksum = hash;
  const receiptPath = resolve(DIR, "temp-receipt-match.json");
  writeFileSync(receiptPath, serializeReceipt(receipt), "utf8");

  try {
    const stdout = execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath} --verify-artifact-checksum ${artifactPath}`, { encoding: "utf8" });
    assert.match(stdout, /Verification: PASS/);
    assert.match(stdout, /Artifact verification: PASS/);
  } finally {
    try { unlinkSync(artifactPath); } catch {}
    try { unlinkSync(receiptPath); } catch {}
  }
});

test("CLI: --verify-artifact-checksum with mismatching checksum fails with non-zero exit", () => {
  const artifactPath = resolve(DIR, "temp-artifact-mismatch.txt");
  writeFileSync(artifactPath, "wrong-content", "utf8");

  const receipt = loadFixture("golden.json");
  receipt.artifactChecksum = "expected-hash-that-does-not-match";
  const receiptPath = resolve(DIR, "temp-receipt-mismatch.json");
  writeFileSync(receiptPath, serializeReceipt(receipt), "utf8");

  try {
    assert.throws(() => {
      execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath} --verify-artifact-checksum ${artifactPath}`, { stdio: "pipe" });
    }, (err: any) => {
      assert.equal(err.status, 1);
      const stderr = err.stderr.toString();
      assert.match(stderr, /Checksum mismatch/);
      return true;
    });
  } finally {
    try { unlinkSync(artifactPath); } catch {}
    try { unlinkSync(receiptPath); } catch {}
  }
});

test("CLI: --verify-artifact-checksum with missing checksum metadata fails", () => {
  const artifactPath = resolve(DIR, "temp-artifact-missing-meta.txt");
  writeFileSync(artifactPath, "some-content", "utf8");

  const receipt = loadFixture("golden.json");
  // Ensure artifactChecksum is not set
  delete receipt.artifactChecksum;
  const receiptPath = resolve(DIR, "temp-receipt-missing-meta.json");
  writeFileSync(receiptPath, serializeReceipt(receipt), "utf8");

  try {
    assert.throws(() => {
      execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath} --verify-artifact-checksum ${artifactPath}`, { stdio: "pipe" });
    }, (err: any) => {
      assert.equal(err.status, 1);
      const stderr = err.stderr.toString();
      assert.match(stderr, /Missing checksum metadata/);
      return true;
    });
  } finally {
    try { unlinkSync(artifactPath); } catch {}
    try { unlinkSync(receiptPath); } catch {}
  }
});

test("CLI: --verify-artifact-checksum with missing artifact file fails", () => {
  const receipt = loadFixture("golden.json");
  receipt.artifactChecksum = "some-checksum";
  const receiptPath = resolve(DIR, "temp-receipt-missing-file.json");
  writeFileSync(receiptPath, serializeReceipt(receipt), "utf8");

  const nonExistentPath = resolve(DIR, "non-existent-artifact-file.txt");

  try {
    assert.throws(() => {
      execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath} --verify-artifact-checksum ${nonExistentPath}`, { stdio: "pipe" });
    }, (err: any) => {
      assert.equal(err.status, 1);
      const stderr = err.stderr.toString();
      assert.match(stderr, /Cannot read artifact file/);
      return true;
    });
  } finally {
    try { unlinkSync(receiptPath); } catch {}
  }
});

test("CLI: verify accepts an exact-limit receipt file", () => {
  const receiptJson = readFileSync(resolve(DIR, "fixtures", "golden.json"), "utf-8");
  const paddingNeeded = MAX_RECEIPT_INPUT_BYTES - Buffer.byteLength(receiptJson, "utf-8");
  assert.ok(paddingNeeded >= 0, "golden fixture must fit inside MAX_RECEIPT_INPUT_BYTES");
  const exactLimitJson = receiptJson + " ".repeat(paddingNeeded);
  assert.equal(Buffer.byteLength(exactLimitJson, "utf-8"), MAX_RECEIPT_INPUT_BYTES);

  const receiptPath = resolve(DIR, "temp-receipt-exact-limit.json");
  writeFileSync(receiptPath, exactLimitJson, "utf-8");
  try {
    const stdout = execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath}`, { encoding: "utf8" });
    assert.match(stdout, /Verification: PASS/);
  } finally {
    try { unlinkSync(receiptPath); } catch {}
  }
});

test("CLI: verify rejects an over-limit receipt file without echoing contents", () => {
  const sentinel = "OVER_LIMIT_SENTINEL_SECRET_PAYLOAD";
  const overLimitPayload = JSON.stringify({ sentinel }) + " ".repeat(MAX_RECEIPT_INPUT_BYTES);
  assert.ok(Buffer.byteLength(overLimitPayload, "utf-8") > MAX_RECEIPT_INPUT_BYTES);

  const receiptPath = resolve(DIR, "temp-receipt-over-limit.json");
  writeFileSync(receiptPath, overLimitPayload, "utf-8");
  try {
    assert.throws(() => {
      execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify ${receiptPath} --json`, { stdio: "pipe" });
    }, (err: any) => {
      assert.equal(err.status, 1);
      const stdout = err.stdout.toString();
      const stderr = err.stderr.toString();
      assert.ok(!stdout.includes(sentinel), "stdout must not echo rejected receipt contents");
      assert.ok(!stderr.includes(sentinel), "stderr must not echo rejected receipt contents");
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.valid, false);
      assert.equal(parsed.errors[0].code, "parse_error");
      assert.match(parsed.errors[0].message, /exceeds maximum size/);
      return true;
    });
  } finally {
    try { unlinkSync(receiptPath); } catch {}
  }
});

test("CLI: verify accepts an exact-limit receipt via stdin (-)", () => {
  const receiptJson = readFileSync(resolve(DIR, "fixtures", "golden.json"), "utf-8");
  const paddingNeeded = MAX_RECEIPT_INPUT_BYTES - Buffer.byteLength(receiptJson, "utf-8");
  const exactLimitJson = receiptJson + " ".repeat(paddingNeeded);
  assert.equal(Buffer.byteLength(exactLimitJson, "utf-8"), MAX_RECEIPT_INPUT_BYTES);

  const stdout = execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify -`, {
    input: exactLimitJson,
    encoding: "utf8",
  });
  assert.match(stdout, /Verification: PASS/);
});

test("CLI: verify rejects an over-limit receipt via stdin (-) without echoing contents", () => {
  const sentinel = "STDIN_OVER_LIMIT_SENTINEL_PAYLOAD";
  const overLimitPayload = JSON.stringify({ sentinel }) + " ".repeat(MAX_RECEIPT_INPUT_BYTES);
  assert.ok(Buffer.byteLength(overLimitPayload, "utf-8") > MAX_RECEIPT_INPUT_BYTES);

  assert.throws(() => {
    execSync(`node --import tsx ${resolve(DIR, "index.ts")} verify -`, {
      input: overLimitPayload,
      stdio: "pipe",
    });
  }, (err: any) => {
    assert.equal(err.status, 1);
    const stdout = err.stdout.toString();
    const stderr = err.stderr.toString();
    assert.ok(!stdout.includes(sentinel), "stdout must not echo rejected stdin contents");
    assert.ok(!stderr.includes(sentinel), "stderr must not echo rejected stdin contents");
    assert.match(stderr, /exceeds maximum size/);
    return true;
  });
});

// ── Offline receipt comparison (issue #711) ──────────────────────────────

function runCompare(leftPath: string, rightPath: string, extra = "") {
  try {
    const stdout = execSync(
      `node --import tsx ${resolve(DIR, "index.ts")} compare ${leftPath} ${rightPath} ${extra}`,
      { encoding: "utf8", stdio: "pipe" },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (err: any) {
    return {
      status: err.status as number,
      stdout: err.stdout.toString() as string,
      stderr: err.stderr.toString() as string,
    };
  }
}

function writeTempReceipt(name: string, mutate: (receipt: any) => void): string {
  const receipt = loadFixture("golden.json") as any;
  mutate(receipt);
  const path = resolve(DIR, name);
  writeFileSync(path, serializeReceipt(receipt), "utf8");
  return path;
}

test("CLI compare: timestamp-only variation is equivalent (exit 0)", () => {
  const golden = resolve(DIR, "fixtures", "golden.json");
  const later = writeTempReceipt("temp-compare-later.json", (r) => {
    r.exportedAt = "2026-07-01T00:00:00.000Z";
  });
  try {
    const { status, stdout } = runCompare(golden, later);
    assert.equal(status, 0);
    assert.match(stdout, /Comparison: EQUIVALENT/);
    assert.match(stdout, /\[export-metadata\] exportedAt:/);
  } finally {
    try { unlinkSync(later); } catch {}
  }
});

test("CLI compare: material change is changed (exit 1) with stable JSON paths", () => {
  const golden = resolve(DIR, "fixtures", "golden.json");
  const changed = writeTempReceipt("temp-compare-changed.json", (r) => {
    r.winningValue = "999";
    r.events[0].ledger += 5;
  });
  try {
    const { status, stdout } = runCompare(golden, changed, "--json");
    assert.equal(status, 1);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, "changed");
    assert.deepEqual(
      parsed.materialChanges.map((c: any) => `${c.category}:${c.path}`),
      ["event-order:events[0].ledger", "outcome:winningValue"],
    );
    // No nonce or sealed payload from either receipt is ever printed.
    const receipt = loadFixture("golden.json");
    for (const entry of Object.values(receipt.bids)) {
      if (entry.nonce) assert.ok(!stdout.includes(entry.nonce));
      if (entry.evidence.ciphertext) assert.ok(!stdout.includes(entry.evidence.ciphertext));
      if (entry.evidence.auditorBlob) assert.ok(!stdout.includes(entry.evidence.auditorBlob));
    }
  } finally {
    try { unlinkSync(changed); } catch {}
  }
});

test("CLI compare: invalid receipt is rejected (exit 2) before comparing", () => {
  const golden = resolve(DIR, "fixtures", "golden.json");
  const tampered = resolve(DIR, "fixtures", "tampered-winner.json");
  const { status, stdout } = runCompare(golden, tampered, "--json");
  assert.equal(status, 2);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "rejected");
  assert.deepEqual(parsed.materialChanges, []);
  assert.ok(parsed.rejections.some((r: any) => r.side === "right" && r.code === "winner_mismatch"));
});

test("CLI compare: different round is rejected (exit 2)", () => {
  const golden = resolve(DIR, "fixtures", "golden.json");
  const otherRound = writeTempReceipt("temp-compare-round2.json", (r) => {
    r.roundId = "2";
    for (const event of r.events) event.roundId = "2";
  });
  try {
    const { status, stdout } = runCompare(golden, otherRound);
    assert.equal(status, 2);
    assert.match(stdout, /Comparison: REJECTED/);
    assert.match(stdout, /roundId/);
  } finally {
    try { unlinkSync(otherRound); } catch {}
  }
});

test("CLI compare: runs offline with no RPC environment configured", () => {
  // Compare must not need CONTRACT_ID/RPC_URL or any network access: the
  // golden fixture against itself succeeds with a bare environment.
  const golden = resolve(DIR, "fixtures", "golden.json");
  const stdout = execSync(
    `node --import tsx ${resolve(DIR, "index.ts")} compare ${golden} ${golden}`,
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  );
  assert.match(stdout, /Comparison: EQUIVALENT/);
  assert.match(stdout, /Receipts are identical/);
});
