// Copyright (c) 2026 Sub Rosa contributors
// Offline CLI for replaying recorded RoundStatusView snapshots without RPC or queue access.

import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { normalizeError } from "@sub-rosa/logging/errors";

import {
  DEFAULT_STALL_THRESHOLD_MS,
  formatReplayReportJson,
  formatReplayReportText,
  MAX_REPLAY_BYTES,
  MAX_REPLAY_SNAPSHOTS,
  replayStatusSnapshots,
} from "./replay-status.js";

export interface ReplayStatusCliOptions {
  inputPath: string | null;
  stallThresholdMs: number;
  maxSnapshots: number;
  maxBytes: number;
  json: boolean;
}

function parsePositiveInt(raw: string, flag: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  void flag;
  return num;
}

export function parseReplayStatusArgs(
  argv: readonly string[],
): { ok: true; options: ReplayStatusCliOptions } | { ok: false; error: string } {
  let inputPath: string | null = null;
  let stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS;
  let maxSnapshots = MAX_REPLAY_SNAPSHOTS;
  let maxBytes = MAX_REPLAY_BYTES;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--input") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "--input requires a file path" };
      }
      inputPath = next;
      i += 1;
    } else if (arg.startsWith("--input=")) {
      const value = arg.slice("--input=".length);
      if (!value) return { ok: false, error: "--input requires a file path" };
      inputPath = value;
    } else if (arg === "--stall-ms") {
      const next = argv[i + 1];
      const parsed = next ? parsePositiveInt(next, "--stall-ms") : null;
      if (parsed === null) {
        return { ok: false, error: "--stall-ms requires a positive integer" };
      }
      stallThresholdMs = parsed;
      i += 1;
    } else if (arg === "--max-snapshots") {
      const next = argv[i + 1];
      const parsed = next ? parsePositiveInt(next, "--max-snapshots") : null;
      if (parsed === null) {
        return { ok: false, error: "--max-snapshots requires a positive integer" };
      }
      maxSnapshots = parsed;
      i += 1;
    } else if (arg === "--max-bytes") {
      const next = argv[i + 1];
      const parsed = next ? parsePositiveInt(next, "--max-bytes") : null;
      if (parsed === null) {
        return { ok: false, error: "--max-bytes requires a positive integer" };
      }
      maxBytes = parsed;
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      return {
        ok: false,
        error:
          "Usage: replay-status-cli --input <snapshots.json> [--stall-ms <ms>] [--max-snapshots <n>] [--max-bytes <n>] [--json]",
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
      error:
        "Usage: replay-status-cli --input <snapshots.json> [--stall-ms <ms>] [--max-snapshots <n>] [--max-bytes <n>] [--json]",
    };
  }

  return {
    ok: true,
    options: { inputPath, stallThresholdMs, maxSnapshots, maxBytes, json },
  };
}

export function runReplayStatusCli(
  argv: readonly string[],
  io: {
    stdout: (chunk: string) => void;
    stderr: (chunk: string) => void;
  } = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  },
): number {
  const parsed = parseReplayStatusArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }

  const { inputPath, stallThresholdMs, maxSnapshots, maxBytes, json } =
    parsed.options;

  let size: number;
  try {
    size = statSync(inputPath!).size;
  } catch (error) {
    io.stderr(
      `Failed to stat snapshots file "${inputPath}": ${normalizeError(error).message}\n`,
    );
    return 1;
  }

  if (size > maxBytes) {
    io.stderr(
      `INPUT_TOO_LARGE: file size ${size} bytes exceeds maximum ${maxBytes} bytes\n`,
    );
    return 1;
  }

  let raw: string;
  try {
    raw = readFileSync(inputPath!, "utf8");
  } catch (error) {
    io.stderr(
      `Failed to read snapshots file "${inputPath}": ${normalizeError(error).message}\n`,
    );
    return 1;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    io.stderr(
      `Failed to parse snapshots JSON "${inputPath}": ${normalizeError(error).message}\n`,
    );
    return 1;
  }

  try {
    const report = replayStatusSnapshots(payload as Parameters<typeof replayStatusSnapshots>[0], {
      stallThresholdMs,
      maxSnapshots,
      maxBytes,
    });
    if (json) {
      io.stdout(`${formatReplayReportJson(report)}\n`);
    } else {
      io.stdout(`${formatReplayReportText(report)}\n`);
    }
    return report.hasIssues ? 1 : 0;
  } catch (error) {
    io.stderr(`${normalizeError(error).message}\n`);
    return 1;
  }
}

const isMain =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  pathToFileURL(process.argv[1]!).href === import.meta.url;

if (isMain) {
  process.exit(runReplayStatusCli(process.argv.slice(2)));
}
