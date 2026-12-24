// Copyright (c) 2026 Sub Rosa contributors
// Types for the jury demo trace. Data lives in demo-trace.generated.ts (from agents:e2e).

import { DEMO_TRACE as GENERATED } from "./demo-trace.generated";

export type LifecyclePhase =
  | "create_round"
  | "commit"
  | "wait_r"
  | "open_reveal"
  | "reveal_all"
  | "clear"
  | "settle";

const LIFECYCLE_PHASES: ReadonlySet<string> = new Set([
  "create_round",
  "commit",
  "wait_r",
  "open_reveal",
  "reveal_all",
  "clear",
  "settle",
]);

function isLifecyclePhase(value: unknown): value is LifecyclePhase {
  return (
    typeof value === "string" && LIFECYCLE_PHASES.has(value)
  );
}

function tracePhases(trace: unknown): LifecyclePhase[] | null {
  if (typeof trace !== "object" || trace === null || !("lifecycle" in trace)) {
    return null;
  }
  const lifecycle = (trace as { lifecycle?: unknown }).lifecycle;
  if (!Array.isArray(lifecycle) || lifecycle.length === 0) return null;
  const phases: LifecyclePhase[] = [];
  for (const entry of lifecycle) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("phase" in entry) ||
      !isLifecyclePhase((entry as { phase?: unknown }).phase)
    ) {
      return null;
    }
    phases.push((entry as { phase: LifecyclePhase }).phase);
  }
  return phases;
}

/** Resolve a phase only when it is present in the supplied trace lifecycle. */
export function resolveLifecyclePhase(
  trace: unknown,
  value: string | null,
): LifecyclePhase | null {
  if (value === null || !isLifecyclePhase(value)) return null;
  return tracePhases(trace)?.includes(value) ? value : null;
}

/** Select the active trace phase, falling back to its first valid lifecycle step. */
export function defaultLifecyclePhase(trace: unknown): LifecyclePhase | null {
  const lifecycle = tracePhases(trace);
  if (!lifecycle) return null;
  const entries = (trace as { lifecycle: Array<{ phase: LifecyclePhase; status?: string }> }).lifecycle;
  const active = entries.find((entry) => entry.status === "active");
  return active?.phase ?? lifecycle[0] ?? null;
}

/**
 * Share a clean URL: keep the current public route but omit unrelated query
 * parameters and fragments that may contain private or temporary state.
 */
export function createShareablePhaseUrl(
  currentHref: string,
  phase: LifecyclePhase,
): string {
  const current = new URL(currentHref);
  const shared = new URL(current.pathname, current.origin);
  shared.searchParams.set("phase", phase);
  return shared.toString();
}

/** Copy feedback is returned to the caller so the UI can announce failures. */
export async function copyShareablePhaseUrl(
  currentHref: string,
  phase: LifecyclePhase,
  clipboard: Pick<Clipboard, "writeText"> | undefined,
): Promise<boolean> {
  try {
    if (!clipboard) throw new Error("Clipboard API is unavailable");
    await clipboard.writeText(createShareablePhaseUrl(currentHref, phase));
    return true;
  } catch {
    return false;
  }
}

export interface DemoTrace {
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
    phase: LifecyclePhase;
    label: string;
    detail: string;
    status: "done" | "active" | "pending";
    timestampMs?: number;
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
    x402: {
      priceUsdc: number;
      settled: boolean;
      tx?: string;
    };
    commitTx?: string;
  }>;
  keeper: {
    openRevealTx?: string;
    drandRound: number;
    blsVerifiedOnChain: boolean;
    reveals: string[];
    clearWinner?: string;
    settleTx?: string;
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

export const DEMO_TRACE = GENERATED as unknown as DemoTrace;

export interface LifecycleTranscriptRow {
  phase: LifecyclePhase;
  phaseIndex: number;
  timestampMs?: number;
  eventLabel: string;
  label: string;
  detail: string;
  status: "done" | "active" | "pending";
}

export function buildLifecycleTranscript(
  lifecycle: DemoTrace["lifecycle"],
): LifecycleTranscriptRow[] {
  const timestampLabels = new Map<number, string>();
  let nextLabel = 1;
  return lifecycle.map((step, phaseIndex) => {
    const timestamp = step.timestampMs;
    let eventLabel: string;
    if (timestamp === undefined) {
      eventLabel = `Phase ${String(phaseIndex + 1).padStart(2, "0")}`;
    } else {
      let label = timestampLabels.get(timestamp);
      if (!label) {
        label = `Event ${String(nextLabel++).padStart(2, "0")}`;
        timestampLabels.set(timestamp, label);
      }
      eventLabel = label;
    }
    return {
      phase: step.phase,
      phaseIndex,
      ...(timestamp === undefined ? {} : { timestampMs: timestamp }),
      eventLabel,
      label: step.label,
      detail: step.detail,
      status: step.status,
    };
  });
}

export interface LifecyclePlaybackState {
  activeIndex: number;
  playing: boolean;
}

export type LifecyclePlaybackAction =
  | { type: "seek"; index: number }
  | { type: "toggle" }
  | { type: "tick" }
  | { type: "pause" };

export function reduceLifecyclePlayback(
  state: LifecyclePlaybackState,
  action: LifecyclePlaybackAction,
  rowCount: number,
): LifecyclePlaybackState {
  if (rowCount === 0) return { activeIndex: 0, playing: false };
  if (action.type === "pause") return { ...state, playing: false };
  if (action.type === "seek") {
    return {
      activeIndex: Math.max(0, Math.min(rowCount - 1, action.index)),
      playing: false,
    };
  }
  if (action.type === "toggle") return { ...state, playing: !state.playing };
  if (state.activeIndex >= rowCount - 1) {
    return { ...state, playing: false };
  }
  return { ...state, activeIndex: state.activeIndex + 1 };
}

export function lifecycleKeyboardTarget(
  key: string,
  currentIndex: number,
  rowCount: number,
): number | undefined {
  if (rowCount === 0) return undefined;
  if (key === "Home") return 0;
  if (key === "End") return rowCount - 1;
  if (key === "ArrowDown") return Math.min(rowCount - 1, currentIndex + 1);
  if (key === "ArrowUp") return Math.max(0, currentIndex - 1);
  return undefined;
}

export const isTraceSettled = (trace: DemoTrace = DEMO_TRACE) =>
  trace.meta.roundStatus === "Settled";

export interface CanonicalTraceCheck {
  ok: boolean;
  errors: string[];
}

const SETTLE_PHASE: LifecyclePhase = "settle";

/**
 * Validate that a demo trace is one canonical ordered trace:
 * every bidder appears exactly once, and there is exactly one settle record
 * at the end of the lifecycle.
 */
export const checkCanonicalTrace = (
  trace: DemoTrace = DEMO_TRACE,
): CanonicalTraceCheck => {
  const errors: string[] = [];

  const seen = new Set<string>();
  for (const bidder of trace.bidders) {
    const id = bidder.address;
    if (!id) {
      errors.push("bidder missing address");
      continue;
    }
    if (seen.has(id)) {
      errors.push(`duplicated bidder: ${id}`);
      continue;
    }
    seen.add(id);
  }

  const settleIndices = trace.lifecycle
    .map((entry, index) => (entry.phase === SETTLE_PHASE ? index : -1))
    .filter((index) => index >= 0);

  if (settleIndices.length === 0) {
    errors.push("missing settle record");
  } else if (settleIndices.length > 1) {
    errors.push(`expected one settle record, found ${settleIndices.length}`);
  } else if (settleIndices[0] !== trace.lifecycle.length - 1) {
    errors.push("settle record must be the final lifecycle entry");
  }

  return { ok: errors.length === 0, errors };
};

export const CAP_SAFETY_COPY = {
  mandateTitle: "Agent mandate caps (off-chain)",
  mandateBody:
    "The principal signs a session mandate limiting maxBid, maxEscrow, and maxAppraisalSpend. The autonomous agent verifies this signature and refuses actions that exceed caps — before any x402 payment or commit is sent.",
  onChainTitle: "Escrow cap (on-chain)",
  onChainBody:
    "At commit, escrow is public on-chain. At reveal, the contract sets valid = (value > 0 && value ≤ escrow). A bid above escrow is recorded but excluded from clearing — escrow is still refunded at settle.",
  notOnChain:
    "maxBid and maxAppraisalSpend are not Soroban-enforced today; they are agent-side safety rails signed by the principal. Only escrow is the on-chain spending ceiling for the sealed bid value.",
};
