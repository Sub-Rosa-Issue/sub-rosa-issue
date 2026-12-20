// Copyright (c) 2026 Sub Rosa contributors
// Text rendering for `receipt-cli compare` (issue #711). The SDK helper
// already redacts nonces and sealed payloads, so this formatter can print
// every value it is given.

import type { ReceiptChange, ReceiptComparisonResult } from "@sub-rosa/sdk";

/** Exit codes: 0 equivalent, 1 changed, 2 rejected. */
export function comparisonExitCode(result: ReceiptComparisonResult): number {
  return result.status === "equivalent" ? 0 : result.status === "changed" ? 1 : 2;
}

function formatChange(change: ReceiptChange): string {
  const left = change.left === null ? "(absent)" : String(change.left);
  const right = change.right === null ? "(absent)" : String(change.right);
  return `  [${change.category}] ${change.path}: ${left} -> ${right}`;
}

export function formatComparisonText(result: ReceiptComparisonResult): string {
  const lines = [`Comparison: ${result.status.toUpperCase()}`];
  if (result.status === "rejected") {
    for (const rejection of result.rejections) {
      const path = rejection.path ? ` [${rejection.path}]` : "";
      lines.push(`  ✖ (${rejection.side}) [${rejection.code}]${path} ${rejection.message}`);
    }
    return lines.join("\n");
  }
  if (result.materialChanges.length > 0) {
    lines.push("Material changes:");
    lines.push(...result.materialChanges.map(formatChange));
  }
  if (result.metadataChanges.length > 0) {
    lines.push("Export metadata differences (harmless):");
    lines.push(...result.metadataChanges.map(formatChange));
  }
  if (result.materialChanges.length === 0 && result.metadataChanges.length === 0) {
    lines.push("Receipts are identical.");
  }
  return lines.join("\n");
}
