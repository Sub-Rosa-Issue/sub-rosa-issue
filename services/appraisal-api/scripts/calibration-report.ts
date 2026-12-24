// Copyright (c) 2026 Sub Rosa contributors
// Offline CLI for the appraisal pricing-model calibration report.
//
// Reads a local labeled dataset JSON file and prints text or JSON. This script
// makes no payment or network requests; it only calls the pure appraise model.
//
// Usage:
//   node --import tsx scripts/calibration-report.ts <dataset.json> [--format text|json]

import { readFileSync } from "node:fs";

import { writeData } from "@sub-rosa/logging";
import { normalizeError } from "@sub-rosa/logging/errors";

import {
  buildCalibrationReport,
  formatCalibrationReportJson,
  formatCalibrationReportText,
} from "../src/calibration.js";

const USAGE =
  "usage: calibration-report <dataset.json> [--format text|json]";

function parseArgs(argv: string[]): { file: string; format: "text" | "json" } {
  let file: string | undefined;
  let format: "text" | "json" = "text";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      writeData(USAGE);
      process.exit(0);
    }
    if (arg === "--format") {
      const value = argv[i + 1];
      if (value !== "text" && value !== "json") {
        throw new Error("--format must be text or json");
      }
      format = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    }
    if (file !== undefined) {
      throw new Error("only one dataset path is allowed");
    }
    file = arg;
  }

  if (file === undefined) {
    throw new Error(USAGE);
  }
  return { file, format };
}

function main(): void {
  const { file, format } = parseArgs(process.argv.slice(2));
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (caught) {
    throw new Error(`could not read dataset JSON: ${normalizeError(caught).message}`);
  }
  const report = buildCalibrationReport(raw);
  writeData(
    format === "json"
      ? formatCalibrationReportJson(report).trimEnd()
      : formatCalibrationReportText(report).trimEnd(),
  );
}

try {
  main();
} catch (caught) {
  process.stderr.write(`${normalizeError(caught).message}\n`);
  process.exitCode = 1;
}
