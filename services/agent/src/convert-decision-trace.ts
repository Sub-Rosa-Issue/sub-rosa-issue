#!/usr/bin/env node
// Copyright (c) 2026 Sub Rosa contributors
// Local conversion command: recorded bidder run JSON -> public decision trace.
//
// This command reads one local file, converts it, validates the generated
// trace, and writes JSON. It never imports the bidder runtime and never makes
// a network request.

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  convertRecordedBidderRun,
  DecisionTraceError,
  type PublicDecisionTrace,
} from "./decision-trace.js";

export interface ConvertDecisionTraceResult {
  trace: PublicDecisionTrace;
  json: string;
}

/** Convert one recorded-run file. Validation happens before anything is written. */
export async function convertDecisionTraceFile(
  inputPath: string,
  outputPath?: string,
): Promise<ConvertDecisionTraceResult> {
  let raw: unknown;
  try {
    raw = JSON.parse((await readFile(resolve(inputPath))).toString("utf8"));
  } catch (error) {
    throw new DecisionTraceError(
      `could not read recorded bidder run: ${error instanceof Error ? error.message : "invalid JSON"}`,
    );
  }
  const trace = convertRecordedBidderRun(raw);
  const json = `${JSON.stringify(trace, null, 2)}\n`;
  if (outputPath) await writeFile(resolve(outputPath), json);
  return { trace, json };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outputPath, ...extra] = process.argv.slice(2);
  if (!inputPath || extra.length > 0) {
    process.stderr.write(
      "usage: convert-decision-trace <recorded-run.json> [public-trace.json]\n",
    );
    process.exitCode = 1;
  } else {
    convertDecisionTraceFile(inputPath, outputPath)
      .then(({ json }) => {
        if (!outputPath) process.stdout.write(json);
      })
      .catch((error: unknown) => {
        process.stderr.write(
          `${error instanceof Error ? error.message : "conversion failed"}\n`,
        );
        process.exitCode = 1;
      });
  }
}
