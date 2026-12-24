// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import { ASSET_FIXTURES } from "./asset-config.js";
import {
  formatAssetReconciliationReport,
  reconcileAssetConfigs,
} from "./asset-reconcile.js";
import { runAssetReconcileCli } from "./asset-reconcile-cli.js";

const ISSUER_A = ASSET_FIXTURES.valid.sac.issuer;
const ISSUER_B = Keypair.random().publicKey();
const CONTRACT_A = ASSET_FIXTURES.valid.sac.contractId;
const CONTRACT_B = StrKey.encodeContract(Buffer.alloc(32, 7));

describe("reconcileAssetConfigs", () => {
  it("reports compatible when web, agent and appraisal agree on native and SAC assets", () => {
    const report = reconcileAssetConfigs([
      {
        source: "web",
        config: {
          ...ASSET_FIXTURES.valid.sac,
          metadata: { displayLabel: "web-only-secret-label", internal: true },
        },
      },
      {
        source: "agent",
        config: {
          ...ASSET_FIXTURES.valid.sac,
          metadata: { sourceUrl: "https://agent.internal.example" },
        },
      },
      {
        source: "appraisal",
        config: ASSET_FIXTURES.valid.native,
      },
    ]);

    assert.equal(report.status, "compatible");
    assert.equal(report.compatible, true);
    assert.equal(report.hasMissing, false);
    assert.deepEqual(report.conflicts, []);
    assert.deepEqual(report.missing, []);
    assert.deepEqual(report.invalid, []);

    const serialized = JSON.stringify(report);
    const formatted = formatAssetReconciliationReport(report);
    assert.doesNotMatch(serialized, /displayLabel|web-only-secret-label|internal\.example|metadata/);
    assert.doesNotMatch(formatted, /displayLabel|web-only-secret-label|internal\.example|metadata/);
  });

  it("detects identical display codes with different issuers", () => {
    const report = reconcileAssetConfigs([
      {
        source: "web",
        config: {
          type: "sac",
          code: "USDC",
          issuer: ISSUER_A,
          contractId: CONTRACT_A,
          decimals: 7,
        },
      },
      {
        source: "agent",
        config: {
          type: "sac",
          code: "USDC",
          issuer: ISSUER_B,
          contractId: CONTRACT_A,
          decimals: 7,
        },
      },
    ]);

    assert.equal(report.status, "incompatible");
    assert.equal(report.compatible, false);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]!.code, "USDC");
    assert.equal(report.conflicts[0]!.field, "issuer");
    assert.deepEqual(report.conflicts[0]!.values, {
      [ISSUER_A]: ["web"],
      [ISSUER_B]: ["agent"],
    });
    assert.deepEqual(report.missing, []);
  });

  it("detects identical display codes with different SAC contract IDs", () => {
    const report = reconcileAssetConfigs([
      {
        source: "web",
        config: {
          type: "sac",
          code: "USDC",
          issuer: ISSUER_A,
          contractId: CONTRACT_A,
          decimals: 7,
        },
      },
      {
        source: "appraisal",
        config: {
          type: "sac",
          code: "USDC",
          issuer: ISSUER_A,
          contractId: CONTRACT_B,
          decimals: 7,
        },
      },
    ]);

    assert.equal(report.status, "incompatible");
    assert.equal(report.compatible, false);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]!.field, "contractId");
  });

  it("detects native vs SAC conflict under the same display code", () => {
    const report = reconcileAssetConfigs([
      {
        source: "web",
        config: { type: "native", code: "XLM", decimals: 7 },
      },
      {
        source: "agent",
        config: {
          type: "sac",
          code: "XLM",
          contractId: CONTRACT_A,
          decimals: 7,
        },
      },
    ]);

    assert.equal(report.status, "incompatible");
    assert.equal(report.compatible, false);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]!.field, "type");
    assert.deepEqual(report.conflicts[0]!.values, {
      native: ["web"],
      sac: ["agent"],
    });
  });

  it("separates omitted decimals and issuer from conflicts", () => {
    const report = reconcileAssetConfigs([
      {
        source: "web",
        config: {
          type: "sac",
          code: "USDC",
          issuer: ISSUER_A,
          contractId: CONTRACT_A,
          decimals: 7,
        },
      },
      {
        source: "agent",
        config: {
          type: "sac",
          code: "USDC",
          contractId: CONTRACT_A,
        },
      },
    ]);

    assert.equal(report.status, "incomplete");
    assert.equal(report.compatible, true);
    assert.equal(report.hasMissing, true);
    assert.deepEqual(report.conflicts, []);
    assert.deepEqual(report.missing, [
      {
        code: "USDC",
        field: "issuer",
        missingSources: ["agent"],
        presentSources: ["web"],
      },
      {
        code: "USDC",
        field: "decimals",
        missingSources: ["agent"],
        presentSources: ["web"],
      },
    ]);
  });

  it("reports conflicting decimals separately from omitted decimals", () => {
    const report = reconcileAssetConfigs([
      {
        source: "web",
        config: {
          type: "sac",
          code: "USDC",
          contractId: CONTRACT_A,
          decimals: 7,
        },
      },
      {
        source: "agent",
        config: {
          type: "sac",
          code: "USDC",
          contractId: CONTRACT_A,
          decimals: 6,
        },
      },
      {
        source: "appraisal",
        config: {
          type: "sac",
          code: "USDC",
          contractId: CONTRACT_A,
        },
      },
    ]);

    assert.equal(report.status, "incompatible");
    assert.equal(report.compatible, false);
    assert.equal(report.hasMissing, true);
    assert.deepEqual(report.conflicts, [
      {
        code: "USDC",
        field: "decimals",
        values: {
          "6": ["agent"],
          "7": ["web"],
        },
      },
    ]);
    assert.deepEqual(report.missing, [
      {
        code: "USDC",
        field: "decimals",
        missingSources: ["appraisal"],
        presentSources: ["agent", "web"],
      },
    ]);
  });

  it("captures malformed inputs via validateAssetConfig without throwing", () => {
    const report = reconcileAssetConfigs([
      { source: "web", config: ASSET_FIXTURES.invalid.malformedContractId },
      { source: "agent", config: ASSET_FIXTURES.invalid.malformedIssuer },
      { source: "appraisal", config: ASSET_FIXTURES.invalid.nullInput },
      { source: "extra", config: ASSET_FIXTURES.valid.native },
    ]);

    assert.equal(report.status, "incompatible");
    assert.equal(report.compatible, false);
    assert.equal(report.invalid.length, 3);
    assert.deepEqual(
      report.invalid.map((e) => [e.source, e.field]),
      [
        ["agent", "issuer"],
        ["appraisal", "type"],
        ["web", "contractId"],
      ],
    );
  });

  it("flags omitted asset code under <missing-code> without conflating with named groups", () => {
    const report = reconcileAssetConfigs([
      { source: "web", config: ASSET_FIXTURES.valid.sacMinimal },
    ]);

    assert.equal(report.status, "incomplete");
    assert.equal(report.compatible, true);
    assert.deepEqual(
      report.missing.map((m) => [m.code, m.field]),
      [
        ["<missing-code>", "code"],
        ["<missing-code>", "decimals"],
      ],
    );
  });
});

describe("asset-reconcile CLI", () => {
  it("emits JSON report and exits 0 for compatible fixtures, 1 for incompatible, and 1 with --strict on missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-rosa-asset-reconcile-"));
    try {
      const okFile = join(dir, "ok.json");
      const missingFile = join(dir, "missing.json");
      const conflictFile = join(dir, "conflict.json");

      writeFileSync(
        okFile,
        JSON.stringify({
          web: { ...ASSET_FIXTURES.valid.sac, metadata: { privateNote: "omit-me" } },
          agent: ASSET_FIXTURES.valid.sac,
        }),
      );
      writeFileSync(
        missingFile,
        JSON.stringify([
          { source: "web", config: ASSET_FIXTURES.valid.sac },
          {
            source: "agent",
            config: {
              type: "sac",
              code: "USDC",
              contractId: CONTRACT_A,
            },
          },
        ]),
      );
      writeFileSync(
        conflictFile,
        JSON.stringify({
          web: ASSET_FIXTURES.valid.sac,
          agent: {
            type: "sac",
            code: "USDC",
            issuer: ISSUER_B,
            contractId: CONTRACT_A,
            decimals: 7,
          },
        }),
      );

      let out = "";
      let err = "";
      const okCode = runAssetReconcileCli(["--input", okFile, "--json"], {
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      assert.equal(okCode, 0, err);
      const okParsed = JSON.parse(out);
      assert.equal(okParsed.status, "compatible");
      assert.equal(okParsed.compatible, true);
      assert.doesNotMatch(out, /privateNote|omit-me/);

      out = "";
      err = "";
      const missingCode = runAssetReconcileCli(["--input", missingFile, "--json"], {
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      assert.equal(missingCode, 0);
      assert.equal(JSON.parse(out).status, "incomplete");

      out = "";
      const strictCode = runAssetReconcileCli(["--input", missingFile, "--strict"], {
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      assert.equal(strictCode, 1);
      assert.match(out, /Asset reconciliation status: incomplete/);

      const spawned = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/asset-reconcile-cli.ts", "--input", conflictFile, "--json"],
        {
          cwd: new URL("..", import.meta.url),
          encoding: "utf8",
        },
      );
      assert.equal(spawned.status, 1);
      const conflictParsed = JSON.parse(spawned.stdout);
      assert.equal(conflictParsed.status, "incompatible");
      assert.equal(conflictParsed.compatible, false);
      assert.equal(conflictParsed.conflicts.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
