import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  networkFingerprint,
  parseReceipt,
  verifyReceipt,
  type RoundReceipt,
} from "@sub-rosa/sdk";

export const RECEIPT_INDEX_VERSION = 1;
export const DEFAULT_RECEIPT_INDEX = ".receipt-index.json";
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DEPTH = 8;
const MAX_ENTRIES = 25_000;
const MAX_U64 = (1n << 64n) - 1n;

export interface ReceiptIndexEntry {
  network: string;
  networkFingerprint: string;
  contractId: string;
  roundId: string;
  files: string[];
}

export interface ReceiptIndex {
  version: typeof RECEIPT_INDEX_VERSION;
  entries: ReceiptIndexEntry[];
}

export interface ReceiptIndexDiagnostic {
  path: string;
  message: string;
}

export interface ReceiptIndexBuildResult {
  index: ReceiptIndex;
  diagnostics: ReceiptIndexDiagnostic[];
}

export interface ReceiptLookupResult {
  files: Array<{ path: string; receipt: RoundReceipt }>;
  stale: ReceiptIndexDiagnostic[];
}

function relativePosix(root: string, file: string): string {
  return relative(root, file).split(sep).join("/");
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalRoundId(value: string): string {
  if (!/^[0-9]{1,20}$/.test(value)) {
    throw new Error("roundId must be a non-negative decimal u64");
  }
  const parsed = BigInt(value);
  if (parsed > MAX_U64) {
    throw new Error("roundId exceeds the u64 maximum");
  }
  return parsed.toString();
}

function collectJsonFiles(
  root: string,
  current: string,
  depth: number,
  files: string[],
  entries: { count: number },
): void {
  if (depth > MAX_DEPTH) {
    throw new Error(`receipt index exceeds maximum directory depth (${MAX_DEPTH})`);
  }
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    compareText(a.name, b.name),
  )) {
    entries.count++;
    if (entries.count > MAX_ENTRIES) {
      throw new Error(`receipt index exceeds maximum directory entry count (${MAX_ENTRIES})`);
    }
    if (entry.isSymbolicLink()) continue;
    const path = join(current, entry.name);
    if (entry.isDirectory()) {
      collectJsonFiles(root, path, depth + 1, files, entries);
    } else if (entry.isFile() && entry.name.endsWith(".json") && path !== join(root, DEFAULT_RECEIPT_INDEX)) {
      files.push(path);
      if (files.length > MAX_FILES) {
        throw new Error(`receipt index exceeds maximum file count (${MAX_FILES})`);
      }
    }
  }
}

function isReceiptIndex(value: unknown): value is ReceiptIndex {
  if (!value || typeof value !== "object") return false;
  const index = value as Partial<ReceiptIndex>;
  let referenceCount = 0;
  return (
    index.version === RECEIPT_INDEX_VERSION &&
    Array.isArray(index.entries) &&
    index.entries.length <= MAX_FILES &&
    index.entries.every((candidate) => {
      if (!candidate || typeof candidate !== "object") return false;
      const entry = candidate as Partial<ReceiptIndexEntry>;
      return (
        typeof entry.network === "string" &&
        entry.network.length > 0 &&
        typeof entry.networkFingerprint === "string" &&
        /^[0-9a-f]{64}$/.test(entry.networkFingerprint) &&
        entry.networkFingerprint === networkFingerprint(entry.network) &&
        typeof entry.contractId === "string" &&
        entry.contractId.startsWith("C") &&
        typeof entry.roundId === "string" &&
        entry.roundId.length <= 20 &&
        /^[0-9]+$/.test(entry.roundId) &&
        canonicalRoundId(entry.roundId) === entry.roundId &&
        Array.isArray(entry.files) &&
        entry.files.length <= MAX_FILES &&
        (referenceCount += entry.files.length) <= MAX_FILES &&
        entry.files.every(
          (path) =>
            typeof path === "string" &&
            path.length > 0 &&
            !path.startsWith("/") &&
            !path.includes("\\") &&
            path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
        )
      );
    })
  );
}

export function buildReceiptIndex(rootDir: string): ReceiptIndexBuildResult {
  const root = resolve(rootDir);
  const files: string[] = [];
  collectJsonFiles(root, root, 0, files, { count: 0 });

  const grouped = new Map<string, ReceiptIndexEntry>();
  const diagnostics: ReceiptIndexDiagnostic[] = [];
  for (const file of files) {
    const path = relativePosix(root, file);
    try {
      const stat = lstatSync(file);
      if (stat.size > MAX_FILE_BYTES) {
        diagnostics.push({ path, message: `file exceeds ${MAX_FILE_BYTES} bytes` });
        continue;
      }
      const receipt = parseReceipt(readFileSync(file, "utf8"));
      const verification = verifyReceipt(receipt);
      if (!verification.valid) {
        diagnostics.push({
          path,
          message: `receipt validation failed: ${verification.issues
            .filter((issue) => issue.severity === "error")
            .map((issue) => issue.code)
            .join(", ")}`,
        });
        continue;
      }
      const fingerprint = networkFingerprint(receipt.network);
      const roundId = canonicalRoundId(receipt.roundId);
      const key = JSON.stringify([
        fingerprint,
        receipt.contractId,
        roundId,
      ]);
      const entry = grouped.get(key) ?? {
        network: receipt.network,
        networkFingerprint: fingerprint,
        contractId: receipt.contractId,
        roundId,
        files: [],
      };
      entry.files.push(path);
      grouped.set(key, entry);
    } catch (error) {
      diagnostics.push({
        path,
        message: `cannot index receipt: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const entries = [...grouped.values()]
    .map((entry) => ({ ...entry, files: entry.files.sort() }))
    .sort((a, b) => {
      const networkOrder = compareText(a.networkFingerprint, b.networkFingerprint);
      if (networkOrder !== 0) return networkOrder;
      const contractOrder = compareText(a.contractId, b.contractId);
      if (contractOrder !== 0) return contractOrder;
      const aRound = BigInt(a.roundId);
      const bRound = BigInt(b.roundId);
      return aRound < bRound ? -1 : aRound > bRound ? 1 : 0;
    });
  diagnostics.sort((a, b) => compareText(a.path, b.path));
  return { index: { version: RECEIPT_INDEX_VERSION, entries }, diagnostics };
}

export function writeReceiptIndex(
  rootDir: string,
  index: ReceiptIndex,
): string {
  const root = resolve(rootDir);
  mkdirSync(root, { recursive: true });
  const path = join(root, DEFAULT_RECEIPT_INDEX);
  writeFileSync(path, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  return path;
}

export function loadReceiptIndex(path: string): ReceiptIndex {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isReceiptIndex(parsed)) {
    throw new Error(`unsupported or malformed receipt index: ${path}`);
  }
  return parsed;
}

export function lookupReceiptIndex(
  indexPath: string,
  index: ReceiptIndex,
  networkFingerprintValue: string,
  contractId: string,
  roundId: string,
): ReceiptLookupResult {
  const indexDir = dirname(resolve(indexPath));
  const normalizedRoundId = canonicalRoundId(roundId);
  const matches = index.entries.filter(
    (entry) =>
      entry.networkFingerprint === networkFingerprintValue &&
      entry.contractId === contractId &&
      entry.roundId === normalizedRoundId,
  );
  const files: ReceiptLookupResult["files"] = [];
  const stale: ReceiptIndexDiagnostic[] = [];
  for (const entry of matches) {
    for (const path of entry.files) {
      const file = resolve(indexDir, path);
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          stale.push({ path, message: "STALE reference is no longer a regular file" });
          continue;
        }
        if (stat.size > MAX_FILE_BYTES) {
          stale.push({ path, message: "STALE referenced file exceeds size limit" });
          continue;
        }
        const receipt = parseReceipt(readFileSync(file, "utf8"));
        if (!verifyReceipt(receipt).valid) {
          stale.push({ path, message: "STALE referenced receipt no longer validates" });
          continue;
        }
        if (
          networkFingerprint(receipt.network) !== entry.networkFingerprint ||
          receipt.contractId !== entry.contractId ||
          canonicalRoundId(receipt.roundId) !== entry.roundId
        ) {
          stale.push({ path, message: "STALE receipt identity no longer matches index entry" });
          continue;
        }
        files.push({ path, receipt });
      } catch {
        stale.push({ path, message: "STALE referenced file is missing or unreadable" });
      }
    }
  }
  files.sort((a, b) => compareText(a.path, b.path));
  stale.sort((a, b) => compareText(a.path, b.path));
  return { files, stale };
}
