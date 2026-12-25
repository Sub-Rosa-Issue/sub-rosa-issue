import { normalizeError } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.keeper.src.queue");
import { systemClock } from "@sub-rosa/time";
import {
  DEFAULT_CHECKPOINT_PATH,
  readCheckpointFile,
} from "./checkpoint.js";
import {
  buildKeeperProgressReport,
  type KeeperProgressReportEntry,
} from "./status.js";
import {
  DEFAULT_STORE_PATH,
  KeeperStore,
  normalizeRoundId,
  parseLeaseMs,
  compareRoundIds,
  readStoredRounds,
  type RoundIdInput,
  type WatchedRound,
  type CompletedArchiveOptions,
  type CompletedArchiveExport,
} from "./store.js";
import * as fs from "node:fs";
import * as path from "node:path";

export { normalizeRoundId, type RoundIdInput, type WatchedRound };

export interface KeeperQueueOptions {
  contractId?: string;
  network?: string;
}

/** Fixed retry-count buckets reported for active (queued + in-flight) rounds. */
export type QueueRetryBucket = "0" | "1" | "2-3" | "4-7" | "8+";

export const QUEUE_RETRY_BUCKETS: readonly QueueRetryBucket[] = [
  "0",
  "1",
  "2-3",
  "4-7",
  "8+",
];

export interface QueueBacklogCounts {
  queued: number;
  inFlight: number;
  terminal: number;
}

export type QueueRetryBuckets = Record<QueueRetryBucket, number>;

export interface QueueBacklogSummary {
  counts: QueueBacklogCounts;
  retryBuckets: QueueRetryBuckets;
  collectedAt: string;
}

export interface BuildQueueBacklogSummaryArgs {
  rounds: WatchedRound[];
  contractId?: string;
  network?: string;
  collectedAt: string;
  /** Live queue membership; when omitted, persisted queueStatus is used. */
  isQueued?: (roundId: string) => boolean;
  isInFlight?: (roundId: string) => boolean;
}

function inBacklogScope(
  round: WatchedRound,
  contractId?: string,
  network?: string,
): boolean {
  if (contractId && round.contractId && round.contractId !== contractId) return false;
  if (network && round.network && round.network !== network) return false;
  return true;
}

function isTerminalRound(round: WatchedRound): boolean {
  return (
    round.lastStatus === "Settled" ||
    round.lastStatus === "Voided" ||
    round.queueStatus === "terminal"
  );
}

function retryBucket(retryCount: number | undefined): QueueRetryBucket {
  const count =
    typeof retryCount === "number" && Number.isFinite(retryCount)
      ? Math.max(0, Math.floor(retryCount))
      : 0;
  if (count === 0) return "0";
  if (count === 1) return "1";
  if (count <= 3) return "2-3";
  if (count <= 7) return "4-7";
  return "8+";
}

/**
 * Build an aggregate backlog snapshot for one contract/network scope. Every
 * in-scope round is counted exactly once: terminal, in-flight, or queued.
 * Retry buckets cover active (queued + in-flight) rounds only.
 */
export function buildQueueBacklogSummary(
  args: BuildQueueBacklogSummaryArgs,
): QueueBacklogSummary {
  const counts: QueueBacklogCounts = { queued: 0, inFlight: 0, terminal: 0 };
  const retryBuckets = Object.fromEntries(
    QUEUE_RETRY_BUCKETS.map((bucket) => [bucket, 0]),
  ) as QueueRetryBuckets;

  for (const round of args.rounds) {
    if (!inBacklogScope(round, args.contractId, args.network)) continue;

    if (isTerminalRound(round)) {
      counts.terminal += 1;
      continue;
    }

    const inFlight = args.isInFlight
      ? args.isInFlight(round.roundId)
      : round.queueStatus === "in-flight";
    // A watched round may not yet have entered the live queue.
    if (!inFlight && args.isQueued && !args.isQueued(round.roundId)) continue;
    if (inFlight) {
      counts.inFlight += 1;
    } else {
      counts.queued += 1;
    }
    retryBuckets[retryBucket(round.retryCount)] += 1;
  }

  return { counts, retryBuckets, collectedAt: args.collectedAt };
}

/**
 * Stable reason a round is, or is not, in the active queue. Used by both the
 * queue's own inclusion rules and the read-only inspection command, so the
 * two can never drift apart.
 */
export type RoundQueueReason =
  | "NOT_FOUND"
  | "TERMINAL"
  | "WRONG_CONTRACT"
  | "WRONG_NETWORK"
  | "IN_FLIGHT"
  | "ACTIVE";

export interface RoundQueueClassification {
  roundId: string;
  reason: RoundQueueReason;
  /** Persisted round status, absent when there is no stored record at all. */
  persistedStatus?: string;
  queueStatus?: WatchedRound["queueStatus"];
  contractId?: string;
  network?: string;
  /** Actual membership in the in-memory queue, checked independently of `reason`. */
  queued: boolean;
}

/**
 * Classify why a round is, or is not, eligible for the active queue. Reads
 * the store and the queue's in-memory membership but never mutates either,
 * so it is safe to call for inspection as well as for the queue's own
 * inclusion decisions.
 */
export function classifyRoundQueueMembership(
  store: KeeperStore,
  queue: Pick<KeeperQueue, "isQueued" | "isInFlight">,
  roundId: RoundIdInput,
  options: KeeperQueueOptions = {},
): RoundQueueClassification {
  const id = normalizeRoundId(roundId);
  const round = store.getRound(id);
  const queued = queue.isQueued(id);

  if (!round) {
    return { roundId: id, reason: "NOT_FOUND", queued };
  }

  const base = {
    roundId: id,
    persistedStatus: round.lastStatus,
    queueStatus: round.queueStatus,
    contractId: round.contractId,
    network: round.network,
  };

  if (round.lastStatus === "Settled" || round.lastStatus === "Voided") {
    return { ...base, reason: "TERMINAL", queued };
  }
  if (options.contractId && round.contractId && round.contractId !== options.contractId) {
    return { ...base, reason: "WRONG_CONTRACT", queued };
  }
  if (options.network && round.network && round.network !== options.network) {
    return { ...base, reason: "WRONG_NETWORK", queued };
  }
  if (queue.isInFlight(id)) {
    return { ...base, reason: "IN_FLIGHT", queued };
  }
  return { ...base, reason: "ACTIVE", queued };
}

/**
 * Classify a round from the persisted store alone, for a process that does not
 * run the watch loop. A round another watcher marked `in-flight` is reported as
 * such; only that watcher's own queue holds it in memory.
 */
export function inspectStoredRound(
  store: KeeperStore,
  roundId: RoundIdInput,
  options: KeeperQueueOptions = {},
): RoundQueueClassification {
  const queue = new KeeperQueue(store, options);
  const isInFlight = (id: RoundIdInput) => store.getRound(id)?.queueStatus === "in-flight";
  return classifyRoundQueueMembership(
    store,
    { isInFlight, isQueued: (id) => queue.isQueued(id) && !isInFlight(id) },
    roundId,
    options,
  );
}

/**
 * KeeperQueue manages the active pipeline of rounds for the watch loop,
 * ensuring strict state separation between queued and in-flight rounds,
 * and reliable persistence handoff during shutdown and restart.
 */
export class KeeperQueue {
  private readonly store: KeeperStore;
  private readonly options: KeeperQueueOptions;
  private queuedRoundIds: Set<string> = new Set();
  private inFlightRoundIds: Set<string> = new Set();
  private stopping = false;

  constructor(store: KeeperStore, options: KeeperQueueOptions = {}) {
    this.store = store;
    this.options = options;
    this.syncWithStore();
  }

  public syncWithStore(): void {
    const rounds = this.store.listRounds();
    for (const r of rounds) {
      const classification = classifyRoundQueueMembership(this.store, this, r.roundId, this.options);
      if (classification.reason === "ACTIVE") {
        this.queuedRoundIds.add(r.roundId);
      }
    }
  }

  /**
   * Classify a single round's queue membership without mutating the queue or
   * the store — for troubleshooting, not for the watch loop.
   */
  public inspect(roundId: RoundIdInput): RoundQueueClassification {
    return classifyRoundQueueMembership(this.store, this, roundId, this.options);
  }

  public enqueue(roundId: RoundIdInput, extra: Partial<WatchedRound> = {}): WatchedRound {
    const id = normalizeRoundId(roundId);
    this.store.addRound(id, {
      ...extra,
      queueStatus: this.inFlightRoundIds.has(id) ? "in-flight" : "queued",
    });
    const round = this.store.getRound(id)!;
    if (round.lastStatus !== "Settled" && round.lastStatus !== "Voided") {
      if (!this.inFlightRoundIds.has(id)) {
        this.queuedRoundIds.add(id);
      }
    }
    return round;
  }

  public claim(): WatchedRound | undefined {
    if (this.stopping) return undefined;
    for (const id of this.queuedRoundIds) {
      this.queuedRoundIds.delete(id);
      this.inFlightRoundIds.add(id);
      this.store.updateRound(id, { queueStatus: "in-flight" });
      return this.store.getRound(id);
    }
    return undefined;
  }

  public complete(roundId: RoundIdInput, update: Partial<WatchedRound> = {}): void {
    const id = normalizeRoundId(roundId);
    this.inFlightRoundIds.delete(id);
    const isTerminal = update.lastStatus === "Settled" || update.lastStatus === "Voided";
    this.store.updateRound(id, {
      ...update,
      queueStatus: isTerminal ? "terminal" : (this.stopping ? undefined : "queued"),
    });
    const round = this.store.getRound(id);
    if (round && !isTerminal) {
      if (!this.stopping) {
        this.queuedRoundIds.add(id);
      }
    }
  }

  public release(roundId: RoundIdInput, update: Partial<WatchedRound> = {}): void {
    const id = normalizeRoundId(roundId);
    this.inFlightRoundIds.delete(id);
    const isTerminal = update.lastStatus === "Settled" || update.lastStatus === "Voided";
    this.store.updateRound(id, {
      ...update,
      queueStatus: isTerminal ? "terminal" : "queued",
    });
    const round = this.store.getRound(id);
    if (round && !isTerminal) {
      this.queuedRoundIds.add(id);
    }
  }

  public isQueued(roundId: RoundIdInput): boolean {
    return this.queuedRoundIds.has(normalizeRoundId(roundId));
  }

  public isInFlight(roundId: RoundIdInput): boolean {
    return this.inFlightRoundIds.has(normalizeRoundId(roundId));
  }

  public getQueuedRounds(): WatchedRound[] {
    return [...this.queuedRoundIds]
      .map((id) => this.store.getRound(id))
      .filter((r): r is WatchedRound => r !== undefined)
      .sort((a, b) => compareRoundIds(a.roundId, b.roundId));
  }

  public getInFlightRounds(): WatchedRound[] {
    return [...this.inFlightRoundIds]
      .map((id) => this.store.getRound(id))
      .filter((r): r is WatchedRound => r !== undefined)
      .sort((a, b) => compareRoundIds(a.roundId, b.roundId));
  }

  public stop(): void {
    this.stopping = true;
  }

  public isStopping(): boolean {
    return this.stopping;
  }

  public size(): number {
    return this.queuedRoundIds.size;
  }

  public inFlightCount(): number {
    return this.inFlightRoundIds.size;
  }

  public exportCompleted(options: CompletedArchiveOptions): CompletedArchiveExport {
    return this.store.exportCompleted(options);
  }

  /**
   * Atomically write an archive page. A failed/interrupted write leaves the
   * destination unchanged and never emits a completion marker.
   */
  public writeCompletedArchive(
    outputPath: string,
    options: CompletedArchiveOptions,
  ): CompletedArchiveExport {
    const exportData = this.store.exportCompleted(options);
    const dir = path.dirname(outputPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(exportData, null, 2), "utf8");
      fs.renameSync(tmp, outputPath);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
    return exportData;
  }
}

function usage() {
  diagnostics.info("usage-npm-run-queue-command-args-commands-add-roundid-a", `
Usage: npm run queue <command> [args]

Commands:
  add <roundId>      Add a round to the watched queue
  list               List all watched rounds and their status
  progress [--store <path>] [--checkpoint <path>] [--json]
                     Report elapsed progress without changing watcher state
  remove <roundId>   Remove a round from the queue
  claim <roundId>    Take the exclusive lease on a round (owner: KEEPER_OWNER)
  release <roundId>  Give back a lease this owner holds on a round
  reconcile          Compare the queue with the checkpoint, read-only (never writes)
  inspect <roundId>  Show why a round is, or isn't, in the active queue
  inspect-work <round|all> [--limit N] [--cursor TOKEN] [--json]
                     List stored work by round, read-only
                     (comma-separated round ids are allowed)
`);
  process.exit(1);
}

function formatProgressReport(entries: KeeperProgressReportEntry[]): string {
  if (entries.length === 0) return "No watched rounds.";
  return entries
    .map((entry) => {
      const elapsed =
        entry.elapsedSeconds === null ? "unknown" : `${entry.elapsedSeconds}s`;
      return [
        `Round ${entry.roundId}: ${entry.classification}`,
        `  phase: ${entry.phase ?? "unknown"}; status: ${entry.status}`,
        `  elapsed: ${elapsed}; retries: ${entry.retryCount}`,
      ].join("\n");
    })
    .join("\n");
}

export const PROGRESS_USAGE = `Usage: npm run queue progress [--store <path>] [--checkpoint <path>] [--json]

Report elapsed progress without changing the queue, checkpoint or leases.
Paths default to KEEPER_STORE_PATH / KEEPER_CHECKPOINT_PATH, then
${DEFAULT_STORE_PATH} / ${DEFAULT_CHECKPOINT_PATH}.
`;

export interface ProgressCliIo {
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Run the read-only progress command and return its exit code. */
export function runProgressCli(
  args: readonly string[],
  io: ProgressCliIo = {
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): number {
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
        io.stderr(`Error: ${arg} needs a path\n${PROGRESS_USAGE}`);
        return 64;
      }
      if (arg === "--store") storePath = value;
      else checkpointPath = value;
      i += 1;
    } else {
      io.stderr(`Error: unknown argument ${JSON.stringify(arg)}\n${PROGRESS_USAGE}`);
      return 64;
    }
  }
  const rounds = readStoredRounds(
    storePath || io.env.KEEPER_STORE_PATH || DEFAULT_STORE_PATH,
  );
  const checkpoint = readCheckpointFile(
    checkpointPath || io.env.KEEPER_CHECKPOINT_PATH || DEFAULT_CHECKPOINT_PATH,
  );
  const report = buildKeeperProgressReport(rounds, checkpoint, systemClock);
  io.stdout(
    `${
      json ? JSON.stringify(report, null, 2) : formatProgressReport(report)
    }\n`,
  );
  return 0;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    usage();
  }

  const cmd = args[0];
  if (cmd === "reconcile") {
    // Dispatched before the store is built: KeeperStore moves a corrupted file
    // aside when it loads, and this command must never change a file.
    process.exitCode = runReconcileCli(args.slice(1), {
      env: process.env,
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    });
    return;
  }
  if (cmd === "inspect-work") {
    // Also dispatched before the store is built, for the same reason.
    const inspectArgs = parseInspectArgs(args.slice(1));
    const page = inspectQueuedWork({
      rounds: inspectArgs.rounds,
      pageSize: inspectArgs.pageSize,
      cursor: inspectArgs.cursor,
    });
    process.stdout.write(
      inspectArgs.json
        ? `${formatQueuedWorkJson(page)}\n`
        : formatQueuedWorkText(page),
    );
    return;
  }
  if (cmd === "progress") {
    // Read-only: never construct KeeperStore, which renames a corrupt file.
    process.exitCode = runProgressCli(args.slice(1));
    return;
  }
  const store = new KeeperStore();
  const contractId = process.env.ROUND_CONTRACT_ID;
  const network = process.env.NETWORK_PASSPHRASE;
  const owner = process.env.KEEPER_OWNER?.trim() || `queue-cli-${process.pid}`;

  if (cmd === "add") {
    const rawRoundId = args[1];
    if (!rawRoundId) {
      diagnostics.error("error-missing-roundid", "Error: missing roundId");
      usage();
    }
    const roundId = normalizeRoundId(rawRoundId);
    const queue = new KeeperQueue(store, { contractId, network });
    queue.enqueue(roundId, { contractId, network });
    diagnostics.info("added-round", `Added round ${roundId} to the queue.`);
  } else if (cmd === "list") {
    const rounds = store.listRounds();
    if (rounds.length === 0) {
      diagnostics.info("queue-is-empty", "Queue is empty.");
      return;
    }
    diagnostics.info("watching", `Watching ${rounds.length} rounds:\n`);
    for (const r of rounds) {
      const extra = r.lastAction ? ` (action: ${r.lastAction})` : "";
      const err = r.lastError ? ` (error: ${r.lastError})` : "";
      const contract = r.contractId ? ` [${r.contractId}]` : "";
      const lease = store.getLease(r.roundId);
      const leased = lease ? ` [lease: ${lease.owner} until ${lease.expiresAtMs}]` : "";
      diagnostics.info("round", `- Round ${r.roundId}${contract}: ${r.lastStatus}${extra}${err} [retries: ${r.retryCount}]${leased}`);
    }
  } else if (cmd === "remove") {
    const rawRoundId = args[1];
    if (!rawRoundId) {
      diagnostics.error("error-missing-roundid-2", "Error: missing roundId");
      usage();
    }
    const roundId = normalizeRoundId(rawRoundId);
    store.removeRound(roundId);
    diagnostics.info("removed-round", `Removed round ${roundId} from the queue.`);
  } else if (cmd === "claim") {
    const rawRoundId = args[1];
    if (!rawRoundId) {
      diagnostics.error("error-missing-roundid-3", "Error: missing roundId");
      usage();
    }
    const roundId = normalizeRoundId(rawRoundId);
    const leaseMs = parseLeaseMs(process.env.KEEPER_LEASE_MS);
    const claim = store.claimRound(roundId, {
      owner,
      contractId,
      network,
      ...(leaseMs !== undefined ? { leaseMs } : {}),
    });
    if (claim.claimed) {
      diagnostics.info("claimed-round-lease", `Claimed round ${roundId} as ${owner} until ${claim.lease.expiresAtMs}.`);
    } else {
      diagnostics.error(
        "round-lease-held",
        `Round ${roundId} is leased by ${claim.lease.owner} until ${claim.lease.expiresAtMs}.`,
      );
      process.exitCode = 1;
    }
  } else if (cmd === "release") {
    const rawRoundId = args[1];
    if (!rawRoundId) {
      diagnostics.error("error-missing-roundid-4", "Error: missing roundId");
      usage();
    }
    const roundId = normalizeRoundId(rawRoundId);
    if (store.releaseLease(roundId, { owner, contractId, network })) {
      diagnostics.info("released-round-lease", `Released the ${roundId} lease held by ${owner}.`);
    } else {
      diagnostics.error("round-lease-not-owned", `Round ${roundId} has no lease held by ${owner}.`);
      process.exitCode = 1;
    }
  } else if (cmd === "inspect") {
    const rawRoundId = args[1];
    if (!rawRoundId) {
      diagnostics.error("error-missing-roundid-5", "Error: missing roundId");
      usage();
    }
    const roundId = normalizeRoundId(rawRoundId);
    const classification = inspectStoredRound(store, roundId, { contractId, network });
    diagnostics.info(
      "round-queue-classification",
      `Round ${classification.roundId}: reason=${classification.reason} queued=${classification.queued} ` +
        `persistedStatus=${classification.persistedStatus ?? "none"} queueStatus=${classification.queueStatus ?? "none"} ` +
        `contractId=${classification.contractId ?? "none"} network=${classification.network ?? "none"}`,
    );
  } else {
    diagnostics.error("unknown-command", `Unknown command: ${cmd}`);
    usage();
  }
}

interface ParsedInspectArgs {
  rounds: "all" | string[];
  pageSize?: number;
  cursor?: string;
  json: boolean;
}

function parseInspectArgs(args: string[]): ParsedInspectArgs {
  let rawSelection: string | undefined;
  let pageSize: number | undefined;
  let cursor: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--limit") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new KeeperQueueQueryError("--limit requires a value");
      }
      i += 1;
      pageSize = Number(value);
      if (!Number.isInteger(pageSize)) {
        throw new KeeperQueueQueryError(
          `--limit must be an integer, got ${JSON.stringify(value)}`,
        );
      }
    } else if (arg === "--cursor") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new KeeperQueueQueryError("--cursor requires a value");
      }
      i += 1;
      cursor = value;
    } else if (arg.startsWith("--")) {
      throw new KeeperQueueQueryError(`unknown option: ${arg}`);
    } else if (rawSelection === undefined) {
      rawSelection = arg;
    } else {
      throw new KeeperQueueQueryError(`unexpected argument: ${arg}`);
    }
  }

  if (rawSelection === undefined || rawSelection.trim() === "") {
    throw new KeeperQueueQueryError(
      "missing round selection: pass a round id, comma-separated round ids, or 'all'",
    );
  }
  const rounds =
    rawSelection.trim() === "all"
      ? "all"
      : rawSelection.split(",").map((part) => part.trim());
  return { rounds, pageSize, cursor, json };
}

const isCli =
  typeof process !== "undefined" &&
  Boolean(
    process.argv[1] &&
      (process.argv[1].endsWith("queue.ts") ||
        process.argv[1].endsWith("queue.js") ||
        process.argv[1].endsWith("queue")),
  );

if (isCli) {
  try {
    main();
  } catch (error) {
    diagnostics.error("error", `Error: ${normalizeError(error).message}`);
    process.exit(1);
  }
}
