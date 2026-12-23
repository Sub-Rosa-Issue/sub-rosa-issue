import { readFileSync } from "node:fs";

export const KEEPER_CHECKPOINT_VERSION = 1;
export const DEFAULT_CHECKPOINT_PATH = "keeper-checkpoint.json";
const U64_MAX = (1n << 64n) - 1n;

export interface KeeperCheckpoint {
  version: typeof KEEPER_CHECKPOINT_VERSION;
  networkPassphrase: string;
  contractId: string;
  nextRoundId: string;
}

export interface CheckpointDiagnostic {
  field: string;
  message: string;
}

export type CheckpointLoadResult =
  | { kind: "missing" }
  | { kind: "valid"; checkpoint: KeeperCheckpoint }
  | { kind: "invalid"; diagnostics: CheckpointDiagnostic[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateKeeperCheckpoint(
  value: unknown,
  expected: { networkPassphrase?: string; contractId?: string } = {},
): { checkpoint?: KeeperCheckpoint; diagnostics: CheckpointDiagnostic[] } {
  const diagnostics: CheckpointDiagnostic[] = [];
  if (!isRecord(value)) {
    return { diagnostics: [{ field: "$", message: "must be a JSON object" }] };
  }
  if (value.version !== KEEPER_CHECKPOINT_VERSION) {
    diagnostics.push({
      field: "version",
      message: `unsupported checkpoint version ${String(value.version)}; supported version is ${KEEPER_CHECKPOINT_VERSION}`,
    });
  }
  if (typeof value.networkPassphrase !== "string" || !value.networkPassphrase.trim()) {
    diagnostics.push({ field: "networkPassphrase", message: "must be a non-empty string" });
  } else if (
    expected.networkPassphrase &&
    value.networkPassphrase !== expected.networkPassphrase
  ) {
    diagnostics.push({ field: "networkPassphrase", message: "does not match the configured network" });
  }
  if (typeof value.contractId !== "string" || !/^C[A-Z2-7]{55}$/.test(value.contractId)) {
    diagnostics.push({ field: "contractId", message: "must be a valid Stellar contract id" });
  } else if (expected.contractId && value.contractId !== expected.contractId) {
    diagnostics.push({ field: "contractId", message: "does not match the configured contract" });
  }
  let nextRoundId: bigint | undefined;
  if (typeof value.nextRoundId !== "string" || !/^[0-9]+$/.test(value.nextRoundId)) {
    diagnostics.push({ field: "nextRoundId", message: "must be a positive decimal round id" });
  } else {
    try {
      nextRoundId = BigInt(value.nextRoundId);
      if (nextRoundId < 1n || nextRoundId > U64_MAX) {
        diagnostics.push({ field: "nextRoundId", message: "must be between 1 and the u64 maximum" });
      }
    } catch {
      diagnostics.push({ field: "nextRoundId", message: "must be a positive decimal round id" });
    }
  }
  if (diagnostics.length > 0) return { diagnostics };
  const networkPassphrase = value.networkPassphrase;
  const contractId = value.contractId;
  if (
    typeof networkPassphrase !== "string" ||
    typeof contractId !== "string" ||
    nextRoundId === undefined
  ) {
    return {
      diagnostics: [{ field: "$", message: "checkpoint validation was incomplete" }],
    };
  }
  return {
    checkpoint: {
      version: KEEPER_CHECKPOINT_VERSION,
      networkPassphrase,
      contractId,
      nextRoundId: nextRoundId.toString(),
    },
    diagnostics,
  };
}

export function loadKeeperCheckpoint(
  path: string,
  expected: { networkPassphrase?: string; contractId?: string } = {},
): CheckpointLoadResult {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { kind: "missing" };
    }
    return {
      kind: "invalid",
      diagnostics: [{
        field: "$",
        message: `cannot read checkpoint: ${error instanceof Error ? error.message : String(error)}`,
      }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    return {
      kind: "invalid",
      diagnostics: [{
        field: "$",
        message: `cannot parse checkpoint: ${error instanceof Error ? error.message : String(error)}`,
      }],
    };
  }
  const result = validateKeeperCheckpoint(parsed, expected);
  if (result.diagnostics.length > 0 || !result.checkpoint) {
    return { kind: "invalid", diagnostics: result.diagnostics };
  }
  return { kind: "valid", checkpoint: result.checkpoint };
}

export function formatCheckpointDiagnostics(
  diagnostics: CheckpointDiagnostic[],
): string {
  return diagnostics.map(({ field, message }) => `  - ${field}: ${message}`).join("\n");
}
