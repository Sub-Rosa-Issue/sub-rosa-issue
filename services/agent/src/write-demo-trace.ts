// Copyright (c) 2026 Sub Rosa contributors
import { createLogger, type Logger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.agent.src.write-demo-trace");
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { readFile, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";

export interface DemoTracePayload {
  meta: {
    title: string;
    network: string;
    contractId: string;
    roundId: number;
    revealRound: number;
    clearingRule: "HighestBid" | "LowestBid";
    recordedAt: string;
    roundStatus: string;
    liveE2e: string[];
    proofScope: string;
  };
  lifecycle: Array<{
    phase: string;
    label: string;
    detail: string;
    status: "done" | "active" | "pending";
  }>;
  bidders: Array<{
    label: string;
    address: string;
    role: "agent" | "human";
    escrowUsdc: number;
    bidUsdc: number | null;
    revealed: boolean;
    valid: boolean;
    winner: boolean;
  }>;
  agents: Array<{
    name: string;
    principal: string;
    sessionKey: string;
    mandate: {
      maxBidUsdc: number;
      maxEscrowUsdc: number;
      maxAppraisalSpendUsdc: number;
      cappedAtMaxBid: boolean;
    };
    appraisal: {
      fairValue: number;
      suggestedMaxBid: number;
      inputsHash: string;
    };
    x402: { priceUsdc: number; settled: boolean };
    commitTx?: string;
  }>;
  keeper: {
    drandRound: number;
    blsVerifiedOnChain: boolean;
    reveals: string[];
    clearWinner?: string;
    contractBalanceFinal: number;
  };
  settlement: {
    operatorReceivedUsdc: number;
    refundsUsdc: number;
    note: string;
  };
  auditor: {
    source: string;
    generatedAt: string;
    secretHex: string;
    publicHex: string;
    blobs: Record<string, string>;
  };
}

const repoPath = (path: string) =>
  path.startsWith("/") ? path : resolve(process.cwd(), "../..", path);

export interface PublicDemoScenario {
  title: string;
  network: string;
  contractId: string;
  roundId: number;
  revealRound: number;
  clearingRule: "HighestBid" | "LowestBid";
}

export interface DemoTraceCheckpoint {
  version: 1;
  scenario: PublicDemoScenario;
  progress: string[];
}

export class DemoTraceCheckpointError extends Error {}

export function makeDemoTraceCheckpoint(
  scenario: PublicDemoScenario,
  progress: readonly string[] = [],
): DemoTraceCheckpoint {
  return { version: 1, scenario: { ...scenario }, progress: [...progress] };
}

export function validateDemoTraceCheckpoint(raw: unknown): DemoTraceCheckpoint {
  if (!raw || typeof raw !== "object") throw new DemoTraceCheckpointError("checkpoint must be an object");
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) throw new DemoTraceCheckpointError("unsupported checkpoint version");
  if (!value.scenario || typeof value.scenario !== "object") throw new DemoTraceCheckpointError("checkpoint scenario is missing");
  const scenario = value.scenario as Record<string, unknown>;
  if (typeof scenario.title !== "string" || typeof scenario.network !== "string" ||
      typeof scenario.contractId !== "string" || !Number.isSafeInteger(scenario.roundId) ||
      !Number.isSafeInteger(scenario.revealRound) ||
      (scenario.clearingRule !== "HighestBid" && scenario.clearingRule !== "LowestBid")) {
    throw new DemoTraceCheckpointError("checkpoint scenario is invalid");
  }
  if (!Array.isArray(value.progress) || value.progress.some((step) => typeof step !== "string")) {
    throw new DemoTraceCheckpointError("checkpoint progress is invalid");
  }
  return makeDemoTraceCheckpoint(scenario as unknown as PublicDemoScenario, value.progress as string[]);
}

export async function writeDemoTraceCheckpoint(
  path: string,
  checkpoint: DemoTraceCheckpoint,
): Promise<void> {
  const checked = validateDemoTraceCheckpoint(checkpoint);
  const out = repoPath(path);
  await mkdir(dirname(out), { recursive: true });
  const temp = `${out}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(checked, null, 2) + "\n", { flag: "wx" });
  await rename(temp, out);
}

export async function readDemoTraceCheckpoint(path: string): Promise<DemoTraceCheckpoint> {
  try {
    return validateDemoTraceCheckpoint(JSON.parse(await readFile(repoPath(path), "utf8")));
  } catch (error) {
    if (error instanceof DemoTraceCheckpointError) throw error;
    throw new DemoTraceCheckpointError(`cannot read checkpoint: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function resumeDemoTraceGeneration(
  checkpointPath: string,
  scenario: PublicDemoScenario,
  steps: readonly string[],
  runStep: (step: string) => Promise<void>,
): Promise<string[]> {
  let checkpoint: DemoTraceCheckpoint;
  try {
    checkpoint = await readDemoTraceCheckpoint(checkpointPath);
  } catch (error) {
    if (error instanceof DemoTraceCheckpointError && /cannot read checkpoint/.test(error.message)) {
      checkpoint = makeDemoTraceCheckpoint(scenario);
      await writeDemoTraceCheckpoint(checkpointPath, checkpoint);
    } else {
      throw error;
    }
  }
  if (JSON.stringify(checkpoint.scenario) !== JSON.stringify(scenario)) {
    throw new DemoTraceCheckpointError("checkpoint scenario does not match current scenario");
  }
  const completed = new Set(checkpoint.progress);
  for (const step of steps) {
    if (completed.has(step)) continue;
    await runStep(step);
    completed.add(step);
    await writeDemoTraceCheckpoint(checkpointPath, makeDemoTraceCheckpoint(scenario, [...completed]));
  }
  return steps.filter((step) => completed.has(step));
}

export async function writeDemoTrace(
  path: string,
  trace: DemoTracePayload,
  logger: Logger = diagnostics,
): Promise<void> {
  const out = repoPath(path);
  await mkdir(dirname(out), { recursive: true });
  const body = [
    "// Generated by `pnpm agents:e2e` — canonical jury demo trace.",
    "// Do not edit by hand; re-run agents:e2e to refresh.",
    "",
    `export const DEMO_TRACE = ${JSON.stringify(trace, null, 2)} as const;`,
    "",
  ].join("\n");
  await writeFile(out, body);
  logger.info("web-demo-trace", "    ✔ web demo trace:", { "out_0": out });
}
