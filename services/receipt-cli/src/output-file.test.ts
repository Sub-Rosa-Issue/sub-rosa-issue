// Copyright (c) 2026 Sub Rosa contributors
// Receipt CLI output-file tests: exclusive temporary files, atomic no-clobber
// publication, refusal to replace an existing receipt, and cleanup when a write
// cannot be finalized.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeOutputFile } from "./output-file.js";

const DIR = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(DIR, "index.ts");
const WRITER_MODULE = pathToFileURL(resolve(DIR, "output-file.ts")).href;
const GOLDEN = resolve(DIR, "fixtures", "golden.json");
const SENTINEL = '{"existing":"receipt that must survive"}\n';

/** A throwaway directory per test, with its own path for cleanup. */
function scratchDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `receipt-cli-${label}-`));
}

/** Temporary files the writer creates are dot-prefixed and suffixed `.tmp-<pid>-<hex>`. */
function tempLeftovers(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".tmp-"));
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, RPC_URL: "", CONTRACT_ID: "" },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * Spawn a separate process that writes `payload` to `target` via the real
 * `writeOutputFile`, after waiting until the shared `startAt` epoch so multiple
 * writers race on the same destination.
 */
function spawnWriter(target: string, payload: string, startAt: number): ChildProcess {
  const script = `
    const { writeOutputFile } = await import(process.env.WRITER_MODULE);
    const now = performance.timeOrigin + performance.now();
    const wait = Number(process.env.WRITER_START_AT) - now;
    if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    try {
      writeOutputFile(process.env.WRITER_TARGET, process.env.WRITER_PAYLOAD);
      process.stdout.write("OK");
    } catch (e) {
      process.stdout.write("ERR:" + (e && e.message ? e.message : String(e)));
      process.exit(2);
    }
  `;
  return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: DIR,
    env: {
      ...process.env,
      WRITER_MODULE,
      WRITER_TARGET: target,
      WRITER_PAYLOAD: payload,
      WRITER_START_AT: String(startAt),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collect(child: ChildProcess): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => done({ stdout, stderr, code }));
  });
}

// ── Writer unit tests ─────────────────────────────────────────────────────

test("writes a fresh output through a temp file and leaves none behind", () => {
  const dir = scratchDir("fresh");
  try {
    const out = join(dir, "receipt.json");
    writeOutputFile(out, '{"ok":true}\n');

    assert.equal(readFileSync(out, "utf8"), '{"ok":true}\n');
    assert.deepEqual(tempLeftovers(dir), []);
    assert.deepEqual(readdirSync(dir), ["receipt.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh output is owner-only (0600) on POSIX", { skip: process.platform === "win32" }, () => {
  const dir = scratchDir("mode");
  try {
    const out = join(dir, "receipt.json");
    writeOutputFile(out, "{}\n");

    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.deepEqual(tempLeftovers(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses an existing non-empty output without truncating or replacing it", () => {
  const dir = scratchDir("refuse");
  try {
    const out = join(dir, "receipt.json");
    writeFileSync(out, SENTINEL, "utf8");

    assert.throws(() => writeOutputFile(out, '{"new":true}\n'), /already exists/);
    assert.throws(() => writeOutputFile(out, '{"new":true}\n'), /--force/);

    assert.equal(readFileSync(out, "utf8"), SENTINEL);
    assert.deepEqual(tempLeftovers(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses an existing empty output without --force and leaves it untouched", () => {
  const dir = scratchDir("empty-refuse");
  try {
    const out = join(dir, "receipt.json");
    writeFileSync(out, "", "utf8");
    assert.equal(statSync(out).size, 0);

    assert.throws(() => writeOutputFile(out, '{"new":true}\n'), /already exists/);

    // An existing empty file counts as an existing destination: it is neither
    // removed nor replaced, and no temp file leaks.
    assert.equal(existsSync(out), true);
    assert.equal(statSync(out).size, 0);
    assert.deepEqual(tempLeftovers(dir), []);
    assert.deepEqual(readdirSync(dir), ["receipt.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("force replaces an existing empty output", () => {
  const dir = scratchDir("empty-force");
  try {
    const out = join(dir, "receipt.json");
    writeFileSync(out, "", "utf8");

    writeOutputFile(out, '{"replaced":true}\n', { force: true });

    assert.equal(readFileSync(out, "utf8"), '{"replaced":true}\n');
    assert.deepEqual(tempLeftovers(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("force replaces an existing non-empty output only once the new file is complete", () => {
  const dir = scratchDir("force");
  try {
    const out = join(dir, "receipt.json");
    writeFileSync(out, SENTINEL, "utf8");

    writeOutputFile(out, '{"replaced":true}\n', { force: true });

    assert.equal(readFileSync(out, "utf8"), '{"replaced":true}\n');
    assert.deepEqual(tempLeftovers(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleans up its temp file when publication is refused because the target exists", () => {
  const dir = scratchDir("eexist-cleanup");
  try {
    const out = join(dir, "receipt.json");
    writeFileSync(out, SENTINEL, "utf8");

    assert.throws(() => writeOutputFile(out, '{"new":true}\n'));

    assert.deepEqual(tempLeftovers(dir), []);
    assert.equal(readFileSync(out, "utf8"), SENTINEL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removes its temp file when the final rename fails", () => {
  const dir = scratchDir("cleanup");
  try {
    // A directory in place of the output file makes the rename fail; the temp
    // file must not survive it, and the destination must be left alone.
    const out = join(dir, "receipt.json");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "keep", "utf8");

    assert.throws(() => writeOutputFile(out, '{"new":true}\n', { force: true }));

    assert.deepEqual(tempLeftovers(dir), []);
    assert.equal(statSync(out).isDirectory(), true);
    assert.equal(readFileSync(join(out, "keep.txt"), "utf8"), "keep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses an oversized payload before creating any temp file", () => {
  const dir = scratchDir("size-cap");
  try {
    const out = join(dir, "receipt.json");
    assert.throws(
      () => writeOutputFile(out, "x".repeat(64), { maxBytes: 16 }),
      /Refusing to write/,
    );

    assert.equal(existsSync(out), false);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent writers to a fresh path keep exactly one intact file and never clobber", async () => {
  const dir = scratchDir("race");
  try {
    const out = join(dir, "receipt.json");
    const payloadA = "A".repeat(4096) + "\n";
    const payloadB = "B".repeat(4096) + "\n";
    const startAt = performance.timeOrigin + performance.now() + 500;

    // Both processes race to publish the same destination without --force. The
    // atomic link guarantees exactly one full payload lands; the loser sees the
    // target already exists and must not overwrite the winner.
    const results = await Promise.all([
      collect(spawnWriter(out, payloadA, startAt)),
      collect(spawnWriter(out, payloadB, startAt)),
    ]);

    const winners = results.filter((r) => r.stdout === "OK");
    const losers = results.filter((r) => r.stdout !== "OK");
    assert.equal(winners.length, 1, `expected exactly one winner: ${JSON.stringify(results)}`);
    assert.equal(losers.length, 1);
    assert.match(losers[0].stdout, /already exists/);

    const content = readFileSync(out, "utf8");
    assert.ok(
      content === payloadA || content === payloadB,
      "the winner's payload must land intact, never a mix",
    );
    assert.deepEqual(tempLeftovers(dir), []);
    assert.deepEqual(readdirSync(dir), ["receipt.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── CLI-level tests ───────────────────────────────────────────────────────

test("CLI: refuses an existing output file and preserves its contents", () => {
  const dir = scratchDir("cli-refuse");
  try {
    const out = join(dir, "redacted.json");
    writeFileSync(out, SENTINEL, "utf8");

    const { status, stderr } = runCli(["redact", GOLDEN, out]);

    assert.equal(status, 1);
    assert.match(stderr, /already exists/);
    assert.match(stderr, /--force/);
    assert.equal(readFileSync(out, "utf8"), SENTINEL);
    assert.deepEqual(tempLeftovers(dir), []);
    assert.deepEqual(readdirSync(dir), ["redacted.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: refuses an existing empty output file without --force", () => {
  const dir = scratchDir("cli-empty-refuse");
  try {
    const out = join(dir, "redacted.json");
    writeFileSync(out, "", "utf8");

    const { status, stderr } = runCli(["redact", GOLDEN, out]);

    assert.equal(status, 1);
    assert.match(stderr, /already exists/);
    assert.equal(statSync(out).size, 0);
    assert.deepEqual(tempLeftovers(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: overwrites an existing empty output file with --force", () => {
  const dir = scratchDir("cli-empty-force");
  try {
    const out = join(dir, "redacted.json");
    writeFileSync(out, "", "utf8");

    const { status, stderr } = runCli(["redact", GOLDEN, out, "--force"]);

    assert.equal(status, 0, stderr);
    const written = readFileSync(out, "utf8");
    assert.ok(written.length > 0);
    assert.doesNotThrow(() => JSON.parse(written));
    assert.deepEqual(tempLeftovers(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: cleans up its temp file when the output cannot be finalized", () => {
  const dir = scratchDir("cli-cleanup");
  try {
    const out = join(dir, "redacted.json");
    mkdirSync(out);

    const { status, stderr } = runCli(["redact", GOLDEN, out, "--force"]);

    assert.equal(status, 1);
    assert.notEqual(stderr.trim(), "");
    assert.deepEqual(tempLeftovers(dir), []);
    assert.equal(statSync(out).isDirectory(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: writes a fresh output file and leaves no temp file behind", () => {
  const dir = scratchDir("cli-happy");
  try {
    const out = join(dir, "redacted.json");

    const { status, stderr } = runCli(["redact", GOLDEN, out]);

    assert.equal(status, 0, stderr);
    const written = readFileSync(out, "utf8");
    assert.doesNotThrow(() => JSON.parse(written));
    assert.deepEqual(tempLeftovers(dir), []);
    assert.deepEqual(readdirSync(dir), ["redacted.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
