// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { normalizeError } from "@sub-rosa/logging/errors";

import {
  formatAssetReconciliationReport,
  normalizeNamedAssetFixtures,
  reconcileAssetConfigs,
} from "./asset-reconcile.js";

export interface AssetReconcileCliOptions {
  inputPath: string | null;
  json: boolean;
  strict: boolean;
}

export function parseAssetReconcileArgs(
  argv: readonly string[],
): { ok: true; options: AssetReconcileCliOptions } | { ok: false; error: string } {
  let inputPath: string | null = null;
  let json = false;
  let strict = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--input") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "--input requires a file path" };
      }
      inputPath = next;
      i += 1;
    } else if (arg.startsWith("--input=")) {
      const value = arg.slice("--input=".length);
      if (!value) {
        return { ok: false, error: "--input requires a file path" };
      }
      inputPath = value;
    } else if (arg === "-h" || arg === "--help") {
      return {
        ok: false,
        error: "Usage: asset-reconcile-cli --input <fixtures.json> [--json] [--strict]",
      };
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    } else if (inputPath === null) {
      inputPath = arg;
    } else {
      return { ok: false, error: `Unexpected positional argument: ${arg}` };
    }
  }

  if (!inputPath) {
    return {
      ok: false,
      error: "Usage: asset-reconcile-cli --input <fixtures.json> [--json] [--strict]",
    };
  }

  return { ok: true, options: { inputPath, json, strict } };
}

export function runAssetReconcileCli(
  argv: readonly string[],
  io: {
    stdout: (chunk: string) => void;
    stderr: (chunk: string) => void;
  } = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  },
): number {
  const parsed = parseAssetReconcileArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }

  const { inputPath, json, strict } = parsed.options;

  let raw: string;
  try {
    raw = readFileSync(inputPath!, "utf8");
  } catch (error) {
    io.stderr(`Failed to read fixtures file "${inputPath}": ${normalizeError(error).message}\n`);
    return 1;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    io.stderr(`Failed to parse fixtures JSON "${inputPath}": ${normalizeError(error).message}\n`);
    return 1;
  }

  let fixtures;
  try {
    fixtures = normalizeNamedAssetFixtures(payload);
  } catch (error) {
    io.stderr(`Invalid fixtures input: ${normalizeError(error).message}\n`);
    return 1;
  }

  const report = reconcileAssetConfigs(fixtures);
  if (json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout(`${formatAssetReconciliationReport(report)}\n`);
  }

  if (!report.compatible) return 1;
  if (strict && report.hasMissing) return 1;
  return 0;
}

const isMain =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  pathToFileURL(process.argv[1]!).href === import.meta.url;

if (isMain) {
  process.exit(runAssetReconcileCli(process.argv.slice(2)));
}
