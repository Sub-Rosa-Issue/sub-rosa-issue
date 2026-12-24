// Copyright (c) 2026 Sub Rosa contributors
// reconcile.ts
//
// Read-only comparison of the keeper's saved queue (`KEEPER_STORE_PATH`) and
// its watch checkpoint (`KEEPER_CHECKPOINT_PATH`).
//
// After a restart an operator needs to know which rounds the two files
// disagree about before deciding whether to resume watching. This module only
// reads. It never constructs `KeeperStore` or `KeeperCheckpointStore`, because
// both move a corrupted file aside and the checkpoint store refuses to load a
// file bound to another deployment. It takes no lease, creates no file and
// writes nothing, so running it twice on the same files gives the same report.
//
// Records are matched on (network, contract, normalized round id). A queue
// record that names no network or contract matches the checkpoint's own, the
// same wildcard the queue and the leases already use, and says so with
// `assumedScope`. Round ids stay strings throughout: they can exceed
// Number.MAX_SAFE_INTEGER.
//
// Two kinds of result are kept apart:
//
//   * a report: both files were read. It may still list discrepancies;
//   * unreadable input: a file is missing, empty, not JSON or the wrong shape,
//     so no report can be produced.
//
// Only terminal progress is compared. Non-terminal differences are expected
// while a keeper runs (the queue is written after a tick, the checkpoint
// during it), so they count as consistent. Terminal progress uses the
// existing STEP_SATISFIED_BY_STATUS mapping: a recorded `settle` or `void`
// step must be satisfied by the status the queue holds.

import * as fs from "node:fs";

import {
  CHECKPOINT_VERSION,
  DEFAULT_CHECKPOINT_PATH,
  STEP_SATISFIED_BY_STATUS,
  type KeeperStep,
} from "./checkpoint.js";
import { DEFAULT_STORE_PATH, compareRoundIds, normalizeRoundId } from "./store.js";

/** Exit codes of the command. */
export const RECONCILE_EXIT = {
  /** Both files were read and nothing needs attention. */
  clean: 0,
  /** Both files were read; there are discrepancies or unusable records. */
  discrepancies: 1,
  /** A file could not be read, so there is no report. */
  unreadable: 2,
  /** The command line was wrong. */
  usage: 64,
} as const;

export type InputName = "store" | "checkpoint";

export type InputErrorCode =
  | "file-missing"
  | "file-not-regular"
  | "file-unreadable"
  | "file-empty"
  | "invalid-json"
  | "invalid-shape"
  | "unsupported-version";

export interface InputError {
  input: InputName;
  path: string;
  code: InputErrorCode;
  message: string;
}

export type SkippedReason = "invalid-record" | "invalid-round-id" | "duplicate-record";

/** A record that could not take part in the comparison. */
export interface SkippedRecord {
  input: InputName;
  /** The record's key in its file. */
  key: string;
  reason: SkippedReason;
}

export type DiscrepancyReason =
  | "missing-checkpoint"
  | "missing-store"
  | "store-terminal-checkpoint-open"
  | "checkpoint-terminal-store-open"
  | "terminal-status-mismatch";

export interface ReconcileEntry {
  roundId: string;
  network: string;
  contractId: string;
  /** Empty for a consistent record. */
  reasons: DiscrepancyReason[];
  /** True when the queue record named no network or contract and matched the checkpoint's. */
  assumedScope?: true;
  store?: { status: string };
  checkpoint?: {
    completedSteps: KeeperStep[];
    lastCompletedStep: KeeperStep | null;
  };
}

export interface ReconcileReport {
  ok: true;
  inputs: {
    store: { path: string };
    checkpoint: { path: string; network: string; contractId: string };
  };
  summary: {
    consistent: number;
    missingCounterparts: number;
    terminalDisagreements: number;
    skipped: number;
    /** True when anything other than `consistent` is non-zero. */
    discrepancies: boolean;
  };
  consistent: ReconcileEntry[];
  missingCounterparts: ReconcileEntry[];
  terminalDisagreements: ReconcileEntry[];
  skipped: SkippedRecord[];
}

export interface UnreadableReport {
  ok: false;
  errors: InputError[];
}

export interface StoreRecordView {
  key: string;
  roundId: string;
  network?: string;
  contractId?: string;
  status: string;
}

export interface CheckpointRecordView {
  key: string;
  roundId: string;
  completedSteps: KeeperStep[];
}

export interface ParsedStore {
  records: StoreRecordView[];
  skipped: SkippedRecord[];
}

export interface ParsedCheckpoint {
  network: string;
  contractId: string;
  records: CheckpointRecordView[];
  skipped: SkippedRecord[];
}

/** Steps that close a round, and the statuses that prove them. */
const TERMINAL_STEPS = ["settle", "void"] as const satisfies readonly KeeperStep[];
const TERMINAL_STATUSES: readonly string[] = [
  ...new Set(TERMINAL_STEPS.flatMap((step) => STEP_SATISFIED_BY_STATUS[step])),
];

const KNOWN_STEPS: readonly string[] = Object.keys(STEP_SATISFIED_BY_STATUS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputError(
  input: InputName,
  path: string,
  code: InputErrorCode,
  message: string,
): InputError {
  return { input, path, code, message };
}

type ReadResult = { ok: true; value: unknown } | { ok: false; error: InputError };

/** Read and parse one JSON file. Never writes, renames or creates anything. */
function readJsonFile(input: InputName, path: string): ReadResult {
  const label = `${input} file`;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, error: inputError(input, path, "file-missing", `${label} does not exist`) };
    }
    return { ok: false, error: inputError(input, path, "file-unreadable", `${label} cannot be read`) };
  }
  if (!stat.isFile()) {
    return { ok: false, error: inputError(input, path, "file-not-regular", `${label} is not a regular file`) };
  }
  let text: string;
  try {
    text = fs.readFileSync(path, "utf-8");
  } catch {
    return { ok: false, error: inputError(input, path, "file-unreadable", `${label} cannot be read`) };
  }
  if (!text.trim()) {
    return { ok: false, error: inputError(input, path, "file-empty", `${label} is empty`) };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: inputError(input, path, "invalid-json", `${label} is not valid JSON`) };
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Parse a queue file. Entries are read from the file as written, so two
 * records that share a round id under different keys are both seen, instead of
 * the last one replacing the first as `KeeperStore` would.
 */
export function parseStoreFile(
  raw: unknown,
  path: string,
): { ok: true; store: ParsedStore } | { ok: false; error: InputError } {
  if (!isRecord(raw) || !isRecord(raw.rounds)) {
    return {
      ok: false,
      error: inputError("store", path, "invalid-shape", 'store file has no "rounds" object'),
    };
  }
  const records: StoreRecordView[] = [];
  const skipped: SkippedRecord[] = [];
  for (const [key, value] of Object.entries(raw.rounds)) {
    if (!isRecord(value)) {
      skipped.push({ input: "store", key, reason: "invalid-record" });
      continue;
    }
    let roundId: string;
    try {
      const candidate = value.roundId ?? key;
      if (typeof candidate !== "string" && typeof candidate !== "number") throw new Error("type");
      roundId = normalizeRoundId(candidate);
    } catch {
      skipped.push({ input: "store", key, reason: "invalid-round-id" });
      continue;
    }
    records.push({
      key,
      roundId,
      network: optionalString(value.network),
      contractId: optionalString(value.contractId),
      status: optionalString(value.lastStatus) ?? "Unknown",
    });
  }
  return { ok: true, store: { records, skipped } };
}

/** Parse a checkpoint file. The file is bound to one network and contract. */
export function parseCheckpointFile(
  raw: unknown,
  path: string,
): { ok: true; checkpoint: ParsedCheckpoint } | { ok: false; error: InputError } {
  if (
    !isRecord(raw) ||
    typeof raw.network !== "string" ||
    typeof raw.contractId !== "string" ||
    !isRecord(raw.rounds)
  ) {
    return {
      ok: false,
      error: inputError(
        "checkpoint",
        path,
        "invalid-shape",
        'checkpoint file needs a "network", a "contractId" and a "rounds" object',
      ),
    };
  }
  if (raw.version !== CHECKPOINT_VERSION) {
    return {
      ok: false,
      error: inputError(
        "checkpoint",
        path,
        "unsupported-version",
        `checkpoint file is not version ${CHECKPOINT_VERSION}`,
      ),
    };
  }
  const records: CheckpointRecordView[] = [];
  const skipped: SkippedRecord[] = [];
  for (const [key, value] of Object.entries(raw.rounds)) {
    if (!isRecord(value)) {
      skipped.push({ input: "checkpoint", key, reason: "invalid-record" });
      continue;
    }
    let roundId: string;
    try {
      roundId = normalizeRoundId(key);
    } catch {
      skipped.push({ input: "checkpoint", key, reason: "invalid-round-id" });
      continue;
    }
    const completedSteps = Array.isArray(value.completedSteps)
      ? value.completedSteps.filter(
          (step): step is KeeperStep => typeof step === "string" && KNOWN_STEPS.includes(step),
        )
      : [];
    records.push({ key, roundId, completedSteps });
  }
  return {
    ok: true,
    checkpoint: { network: raw.network, contractId: raw.contractId, records, skipped },
  };
}

function terminalReasons(status: string, steps: readonly KeeperStep[]): DiscrepancyReason[] {
  const terminalSteps = TERMINAL_STEPS.filter((step) => steps.includes(step));
  const storeTerminal = TERMINAL_STATUSES.includes(status);
  if (storeTerminal && terminalSteps.length === 0) return ["store-terminal-checkpoint-open"];
  if (!storeTerminal && terminalSteps.length > 0) return ["checkpoint-terminal-store-open"];
  if (storeTerminal && terminalSteps.some((step) => !STEP_SATISFIED_BY_STATUS[step].includes(status))) {
    return ["terminal-status-mismatch"];
  }
  return [];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareEntries(a: ReconcileEntry, b: ReconcileEntry): number {
  return (
    compareText(a.contractId, b.contractId) ||
    compareText(a.network, b.network) ||
    compareRoundIds(a.roundId, b.roundId)
  );
}

interface Slot {
  roundId: string;
  network: string;
  contractId: string;
  assumedScope: boolean;
  store?: StoreRecordView;
  checkpoint?: CheckpointRecordView;
}

/** Pure comparison of two parsed files. */
export function reconcileProgress(
  store: ParsedStore,
  checkpoint: ParsedCheckpoint,
  paths: { store: string; checkpoint: string },
): ReconcileReport {
  const slots = new Map<string, Slot>();
  const skipped: SkippedRecord[] = [...store.skipped, ...checkpoint.skipped];
  const slotFor = (network: string, contractId: string, roundId: string, assumed: boolean): Slot => {
    const id = JSON.stringify([network, contractId, roundId]);
    let slot = slots.get(id);
    if (!slot) {
      slot = { roundId, network, contractId, assumedScope: assumed };
      slots.set(id, slot);
    }
    return slot;
  };

  for (const record of store.records) {
    const network = record.network ?? checkpoint.network;
    const contractId = record.contractId ?? checkpoint.contractId;
    const assumed = record.network === undefined || record.contractId === undefined;
    const slot = slotFor(network, contractId, record.roundId, assumed);
    if (slot.store) skipped.push({ input: "store", key: record.key, reason: "duplicate-record" });
    else slot.store = record;
  }
  for (const record of checkpoint.records) {
    const slot = slotFor(checkpoint.network, checkpoint.contractId, record.roundId, false);
    if (slot.checkpoint) skipped.push({ input: "checkpoint", key: record.key, reason: "duplicate-record" });
    else slot.checkpoint = record;
  }

  const consistent: ReconcileEntry[] = [];
  const missingCounterparts: ReconcileEntry[] = [];
  const terminalDisagreements: ReconcileEntry[] = [];

  for (const slot of slots.values()) {
    const entry: ReconcileEntry = {
      roundId: slot.roundId,
      network: slot.network,
      contractId: slot.contractId,
      reasons: [],
    };
    if (slot.store && slot.assumedScope) entry.assumedScope = true;
    if (slot.store) entry.store = { status: slot.store.status };
    if (slot.checkpoint) {
      const steps = slot.checkpoint.completedSteps;
      entry.checkpoint = {
        completedSteps: [...steps],
        lastCompletedStep: steps.length > 0 ? steps[steps.length - 1] : null,
      };
    }
    if (slot.store && slot.checkpoint) {
      entry.reasons = terminalReasons(slot.store.status, slot.checkpoint.completedSteps);
      (entry.reasons.length === 0 ? consistent : terminalDisagreements).push(entry);
    } else {
      entry.reasons = [slot.store ? "missing-checkpoint" : "missing-store"];
      missingCounterparts.push(entry);
    }
  }

  consistent.sort(compareEntries);
  missingCounterparts.sort(compareEntries);
  terminalDisagreements.sort(compareEntries);
  skipped.sort(
    (a, b) => compareText(a.input, b.input) || compareText(a.key, b.key) || compareText(a.reason, b.reason),
  );

  return {
    ok: true,
    inputs: {
      store: { path: paths.store },
      checkpoint: { path: paths.checkpoint, network: checkpoint.network, contractId: checkpoint.contractId },
    },
    summary: {
      consistent: consistent.length,
      missingCounterparts: missingCounterparts.length,
      terminalDisagreements: terminalDisagreements.length,
      skipped: skipped.length,
      discrepancies:
        missingCounterparts.length + terminalDisagreements.length + skipped.length > 0,
    },
    consistent,
    missingCounterparts,
    terminalDisagreements,
    skipped,
  };
}

/** Read both files and compare them. Reads only. */
export function reconcileFiles(paths: {
  store: string;
  checkpoint: string;
}): ReconcileReport | UnreadableReport {
  const errors: InputError[] = [];

  const storeRead = readJsonFile("store", paths.store);
  const storeParsed = storeRead.ok ? parseStoreFile(storeRead.value, paths.store) : undefined;
  if (!storeRead.ok) errors.push(storeRead.error);
  else if (storeParsed && !storeParsed.ok) errors.push(storeParsed.error);

  const checkpointRead = readJsonFile("checkpoint", paths.checkpoint);
  let checkpointParsed = checkpointRead.ok
    ? parseCheckpointFile(checkpointRead.value, paths.checkpoint)
    : undefined;
  if (!checkpointRead.ok) {
    if (checkpointRead.error.code === "file-missing") {
      // A checkpoint is created on the first keeper write. Before that, treat
      // a missing file as an empty checkpoint instead of failing the report.
      checkpointParsed = {
        ok: true,
        checkpoint: { network: "", contractId: "", records: [], skipped: [] },
      };
    } else {
      errors.push(checkpointRead.error);
    }
  } else if (checkpointParsed && !checkpointParsed.ok) {
    errors.push(checkpointParsed.error);
  }

  if (!storeParsed?.ok || !checkpointParsed?.ok) return { ok: false, errors };
  return reconcileProgress(storeParsed.store, checkpointParsed.checkpoint, paths);
}

export function exitCodeFor(result: ReconcileReport | UnreadableReport): number {
  if (!result.ok) return RECONCILE_EXIT.unreadable;
  return result.summary.discrepancies ? RECONCILE_EXIT.discrepancies : RECONCILE_EXIT.clean;
}

/** Longest file-supplied string echoed in the text report. */
const MAX_ECHO = 96;

/** Quote file-supplied text so a control character cannot forge a report line. */
function quote(value: string): string {
  return JSON.stringify(value.length > MAX_ECHO ? `${value.slice(0, MAX_ECHO)}…` : value);
}

export function formatJson(result: ReconcileReport | UnreadableReport): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

function describeEntry(entry: ReconcileEntry): string {
  const parts = [`round ${entry.roundId}`, `contract ${quote(entry.contractId)}`, `network ${quote(entry.network)}`];
  const seen: string[] = [];
  if (entry.store) seen.push(`store=${quote(entry.store.status)}`);
  if (entry.checkpoint) {
    seen.push(`checkpoint=${entry.checkpoint.lastCompletedStep ?? "none"}`);
  }
  const reasons = entry.reasons.length > 0 ? `  ${entry.reasons.join(", ")}` : "";
  const assumed = entry.assumedScope ? "  (scope assumed from checkpoint)" : "";
  return `  ${parts.join(" ")}  ${seen.join(" ")}${reasons}${assumed}`;
}

function section(title: string, entries: readonly ReconcileEntry[]): string[] {
  return [`${title} (${entries.length})`, ...entries.map(describeEntry), ""];
}

export function formatText(result: ReconcileReport | UnreadableReport): string {
  if (!result.ok) {
    const lines = ["Keeper reconcile: unreadable input, no report produced", ""];
    for (const error of result.errors) {
      lines.push(`  ${error.input}: ${error.code}  ${error.message} (${quote(error.path)})`);
    }
    return `${lines.join("\n")}\n`;
  }
  const { summary } = result;
  const lines = [
    "Keeper reconcile report (read-only)",
    `store:      ${quote(result.inputs.store.path)}`,
    `checkpoint: ${quote(result.inputs.checkpoint.path)}`,
    "",
    `Summary: ${summary.consistent} consistent, ${summary.missingCounterparts} missing counterparts, ` +
      `${summary.terminalDisagreements} terminal disagreements, ${summary.skipped} skipped`,
    "",
    ...section("Consistent", result.consistent),
    ...section("Missing counterparts", result.missingCounterparts),
    ...section("Terminal disagreements", result.terminalDisagreements),
    `Skipped records (${result.skipped.length})`,
    ...result.skipped.map((s) => `  ${s.input} ${quote(s.key)}  ${s.reason}`),
    "",
    summary.discrepancies
      ? "Result: discrepancies found; review them before resuming the watcher"
      : "Result: no discrepancies",
  ];
  return `${lines.join("\n")}\n`;
}

export interface ReconcileCliIo {
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const RECONCILE_USAGE = `Usage: npm run queue reconcile [--store <path>] [--checkpoint <path>] [--json]

Compare the saved queue with the watch checkpoint without changing either.
Paths default to KEEPER_STORE_PATH / KEEPER_CHECKPOINT_PATH, then
${DEFAULT_STORE_PATH} / ${DEFAULT_CHECKPOINT_PATH}.

Exit codes: ${RECONCILE_EXIT.clean} no discrepancies, ${RECONCILE_EXIT.discrepancies} discrepancies found, ` +
  `${RECONCILE_EXIT.unreadable} unreadable input, ${RECONCILE_EXIT.usage} usage error.
`;

/** Run the command and return its exit code. */
export function runReconcileCli(args: readonly string[], io: ReconcileCliIo): number {
  let storePath: string | undefined;
  let checkpointPath: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--store" || arg === "--checkpoint") {
      const value = args[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) {
        io.stderr(`Error: ${arg} needs a path\n${RECONCILE_USAGE}`);
        return RECONCILE_EXIT.usage;
      }
      if (arg === "--store") storePath = value;
      else checkpointPath = value;
      i += 1;
    } else {
      io.stderr(`Error: unknown argument ${quote(arg)}\n${RECONCILE_USAGE}`);
      return RECONCILE_EXIT.usage;
    }
  }

  const result = reconcileFiles({
    store: storePath || io.env.KEEPER_STORE_PATH || DEFAULT_STORE_PATH,
    checkpoint: checkpointPath || io.env.KEEPER_CHECKPOINT_PATH || DEFAULT_CHECKPOINT_PATH,
  });
  if (json) io.stdout(formatJson(result));
  else if (result.ok) io.stdout(formatText(result));
  else io.stderr(formatText(result));
  return exitCodeFor(result);
}
