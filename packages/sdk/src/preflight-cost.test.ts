// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { formatSubRosaError } from "./diagnostics.js";
import { SubRosaPreflightError } from "./errors.js";
import type { PreflightResult } from "./preflight.js";
import {
  PreflightCostInputError,
  summarizePreflightCosts,
  type PreflightCostInput,
} from "./preflight-cost.js";

const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ok = (
  operation: PreflightCostInput["operation"],
  fee?: PreflightCostInput["fee"],
  resources?: PreflightCostInput["resources"],
): PreflightCostInput => ({ ok: true, operation, ...(fee ? { fee } : {}), ...(resources ? { resources } : {}) });

const FULL = { instructions: 1000, readOnlyEntries: 2, readWriteEntries: 1 };

describe("summarizePreflightCosts", () => {
  it("sums repeated reveals and tracks the peak", () => {
    const report = summarizePreflightCosts([
      ok("reveal", { transactionFee: 100, minResourceFee: 500n }, { ...FULL, instructions: 1000 }),
      ok("reveal", { transactionFee: 100, minResourceFee: 900n }, { ...FULL, instructions: 3000 }),
      ok("reveal", { transactionFee: 100, minResourceFee: 700n }, { ...FULL, instructions: 2000 }),
    ]);
    const reveal = report.operations.reveal!;

    assert.equal(reveal.attempts, 3);
    assert.equal(reveal.succeeded, 3);
    assert.equal(reveal.metrics.baseFee.total, "300");
    assert.equal(reveal.metrics.resourceFee.total, "2100");
    assert.equal(reveal.metrics.resourceFee.peak, "900");
    assert.equal(reveal.metrics.instructions.total, "6000");
    assert.equal(reveal.metrics.instructions.peak, "3000");
    assert.equal(reveal.incomplete, false);
    assert.equal(report.incomplete, false);
    // Base and resource fees stay separate; the combined figure is their sum.
    assert.equal(report.combinedFee.total, "2400");
  });

  it("reports a failed settle separately and never sums it", () => {
    const error = new SubRosaPreflightError({
      kind: "contract_error",
      operation: "settle",
      message: "Contract rejected call: not ready",
    });
    const failed: PreflightResult<unknown> = {
      ok: false,
      operation: "settle",
      error,
      diagnostic: formatSubRosaError(error),
      fee: { transactionFee: 100, minResourceFee: 123_456n },
    };
    const report = summarizePreflightCosts([
      ok("commit", { transactionFee: 100, minResourceFee: 10n }, FULL),
      failed,
    ]);

    assert.equal(report.failures.length, 1);
    assert.deepEqual(report.failures[0], {
      index: 1,
      operation: "settle",
      kind: "contract_error",
      message: "Contract rejected call: not ready",
      estimates: { baseFee: "100", resourceFee: "123456" },
    });
    const settle = report.operations.settle!;
    assert.deepEqual([settle.attempts, settle.succeeded, settle.failed], [1, 0, 1]);
    assert.equal(settle.metrics.resourceFee.total, "0");
    assert.equal(settle.metrics.resourceFee.peak, null);
    assert.equal(settle.incomplete, true, "an operation with no successful sample has no estimate");
    assert.equal(report.overall.metrics.resourceFee.total, "10");
    assert.equal(report.overall.failed, 1);
  });

  it("marks partial estimates incomplete and names what is missing", () => {
    const report = summarizePreflightCosts([
      ok("commit", { transactionFee: 100, minResourceFee: 10n }, FULL),
      ok("commit", { transactionFee: 100 }, { instructions: 500 }),
    ]);
    const commit = report.operations.commit!;

    assert.equal(commit.incomplete, true);
    assert.deepEqual(commit.missingMetrics, ["resourceFee", "readOnlyEntries", "readWriteEntries"]);
    assert.equal(commit.metrics.resourceFee.samples, 1);
    assert.equal(commit.metrics.resourceFee.missing, 1);
    assert.equal(commit.metrics.instructions.total, "1500");
    assert.equal(report.incomplete, true);
    assert.equal(report.combinedFee.samples, 1);
    assert.equal(report.combinedFee.missing, 1);
  });

  it("keeps every digit beyond the safe integer range", () => {
    const huge = 2n ** 64n + 7n; // 18446744073709551623
    const report = summarizePreflightCosts([
      ok("settle", { transactionFee: 100, minResourceFee: huge }, { ...FULL, instructions: Number.MAX_SAFE_INTEGER }),
      ok("settle", { transactionFee: 100, minResourceFee: huge + 1n }, FULL),
    ]);
    const settle = report.operations.settle!;

    assert.equal(settle.metrics.resourceFee.total, (2n * huge + 1n).toString());
    assert.equal(settle.metrics.resourceFee.peak, (huge + 1n).toString());
    assert.equal(settle.metrics.instructions.peak, String(Number.MAX_SAFE_INTEGER));
    // Summing two safe-range values may leave the safe range; it must stay exact.
    const sum = summarizePreflightCosts([
      ok("settle", undefined, { instructions: Number.MAX_SAFE_INTEGER }),
      ok("settle", undefined, { instructions: Number.MAX_SAFE_INTEGER }),
    ]);
    assert.equal(sum.operations.settle!.metrics.instructions.total, (2n * BigInt(Number.MAX_SAFE_INTEGER)).toString());
  });

  it("refuses a number that is no longer exact", () => {
    assert.throws(
      () => summarizePreflightCosts([ok("settle", { transactionFee: 2 ** 53 })]),
      PreflightCostInputError,
    );
    assert.throws(() => summarizePreflightCosts([ok("settle", { transactionFee: -1 })]), PreflightCostInputError);
    assert.throws(() => summarizePreflightCosts([ok("settle", { transactionFee: 1.5 })]), PreflightCostInputError);
  });

  it("is JSON-safe and orders operations by lifecycle, not input order", () => {
    const report = summarizePreflightCosts([
      ok("settle", { transactionFee: 100, minResourceFee: 2n ** 70n }, FULL),
      ok("create_round", { transactionFee: 100, minResourceFee: 1n }, FULL),
    ]);
    const roundTripped = JSON.parse(JSON.stringify(report));
    assert.deepEqual(roundTripped, report);
    assert.deepEqual(Object.keys(report.operations), ["create_round", "settle"]);
  });

  it("handles an empty round", () => {
    const report = summarizePreflightCosts([]);
    assert.equal(report.overall.attempts, 0);
    assert.equal(report.overall.incomplete, true);
    assert.equal(report.incomplete, true);
  });
});

describe("offline example", () => {
  it("prints a report that matches the documented figures", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/preflight-cost-example.ts"], {
      cwd: sdkRoot,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(report.operations.reveal.attempts, 3);
    assert.equal(report.operations.reveal.metrics.resourceFee.total, "125000");
    assert.equal(report.operations.reveal.metrics.instructions.peak, "3400000");
    assert.equal(report.operations.reveal.incomplete, true);
    assert.equal(report.failures[0].operation, "settle");
    assert.equal(report.incomplete, true);
  });
});
