// Copyright (c) 2026 Sub Rosa contributors
//
// Offline comparison of two recorded deployment rehearsals. Both fixtures are
// evaluated with the CURRENT readiness rules (`runMainnetReadiness` in fixture
// mode), then matched check-by-check on their stable identifier. Nothing here
// reaches the network, builds a transaction or touches a key.

import type { MainnetManifest } from "./mainnet-artifacts.js";
import {
  defaultMainnetReadinessInput,
  runMainnetReadiness,
  type MainnetReadinessFixture,
  type MainnetReadinessReport,
  type ReadinessCheck,
  type ReadinessStatus,
} from "./mainnet-readiness.js";

export const READINESS_DIFF_VERSION = 1;

/** A report listed the same check identifier twice, so matching is ambiguous. */
export class ReadinessDiffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadinessDiffError";
  }
}

export interface ReadinessChange {
  id: string;
  label: string;
  /** `null` when the check does not appear in that run. */
  before: ReadinessStatus | null;
  after: ReadinessStatus | null;
  /** The message from the run the check is judged in (after, else before). */
  message: string;
}

export type MissingEvidenceKind =
  /** A check that ran before is absent from the later run. */
  | "check-missing"
  /** A deployment field that was readable before can no longer be read. */
  | "field-unreadable";

export interface MissingEvidence {
  kind: MissingEvidenceKind;
  id: string;
  label: string;
  detail: string;
}

export interface ReadinessDiff {
  version: typeof READINESS_DIFF_VERSION;
  before: ReadinessDiffSideSummary;
  after: ReadinessDiffSideSummary;
  /** Checks that are now blocking and were not blocking (or did not exist). */
  newBlockers: ReadinessChange[];
  /** Checks whose severity went down (block to warn/pass, warn to pass). */
  resolutions: ReadinessChange[];
  /** Checks that are now warning and previously passed (or did not exist). */
  newWarnings: ReadinessChange[];
  /** Evidence the earlier run had and the later run lacks. */
  missingEvidence: MissingEvidence[];
  /** Passing checks that exist only in the later run. Informational. */
  newChecks: ReadinessChange[];
  unchangedCount: number;
  /** True when the later run is worse: a new blocker, warning or lost evidence. */
  regression: boolean;
}

export interface ReadinessDiffSideSummary {
  label: string;
  passCount: number;
  warnCount: number;
  blockCount: number;
}

const SEVERITY: Record<ReadinessStatus, number> = { pass: 0, warn: 1, block: 2 };

/** Code-unit order, so output never depends on the host locale. */
const byId = (a: { id: string }, b: { id: string }): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function indexChecks(
  report: MainnetReadinessReport,
  side: string,
): Map<string, ReadinessCheck> {
  const map = new Map<string, ReadinessCheck>();
  for (const item of report.checks) {
    if (map.has(item.id)) {
      throw new ReadinessDiffError(
        `the ${side} report lists check "${item.id}" more than once`,
      );
    }
    map.set(item.id, item);
  }
  return map;
}

function summarize(label: string, report: MainnetReadinessReport): ReadinessDiffSideSummary {
  return {
    label,
    passCount: report.passCount,
    warnCount: report.warnCount,
    blockCount: report.blockCount,
  };
}

/**
 * Compare two readiness reports. Checks are matched by `id`, never by position,
 * so reordering a report changes nothing.
 */
export function diffReadinessReports(
  beforeReport: MainnetReadinessReport,
  afterReport: MainnetReadinessReport,
  labels: { before?: string; after?: string } = {},
): ReadinessDiff {
  const before = indexChecks(beforeReport, "before");
  const after = indexChecks(afterReport, "after");

  const newBlockers: ReadinessChange[] = [];
  const resolutions: ReadinessChange[] = [];
  const newWarnings: ReadinessChange[] = [];
  const newChecks: ReadinessChange[] = [];
  const missingEvidence: MissingEvidence[] = [];
  let unchangedCount = 0;

  for (const [id, later] of after) {
    const earlier = before.get(id);
    const change: ReadinessChange = {
      id,
      label: later.label,
      before: earlier ? earlier.status : null,
      after: later.status,
      message: later.message,
    };
    const from = earlier ? SEVERITY[earlier.status] : -1;
    const to = SEVERITY[later.status];

    if (earlier && from === to) {
      unchangedCount += 1;
    } else if (to > from) {
      if (later.status === "block") newBlockers.push(change);
      else if (later.status === "warn") newWarnings.push(change);
      else newChecks.push(change); // a passing check that did not exist before
    } else {
      resolutions.push(change);
    }
  }

  for (const [id, earlier] of before) {
    if (!after.has(id)) {
      missingEvidence.push({
        kind: "check-missing",
        id,
        label: earlier.label,
        detail: `the check ran before (${earlier.status}) but is absent from the later run`,
      });
    }
  }

  const unreadableBefore = new Set(
    (beforeReport.deployment?.unreadable ?? []).map((f) => f.field),
  );
  for (const field of afterReport.deployment?.unreadable ?? []) {
    if (!unreadableBefore.has(field.field)) {
      missingEvidence.push({
        kind: "field-unreadable",
        id: `deployment.${field.field}`,
        label: field.label,
        detail: "readable before, but could not be read from the later deployment",
      });
    }
  }

  newBlockers.sort(byId);
  resolutions.sort(byId);
  newWarnings.sort(byId);
  newChecks.sort(byId);
  missingEvidence.sort(byId);

  return {
    version: READINESS_DIFF_VERSION,
    before: summarize(labels.before ?? "before", beforeReport),
    after: summarize(labels.after ?? "after", afterReport),
    newBlockers,
    resolutions,
    newWarnings,
    missingEvidence,
    newChecks,
    unchangedCount,
    regression:
      newBlockers.length > 0 || newWarnings.length > 0 || missingEvidence.length > 0,
  };
}

/**
 * Evaluate a recorded fixture with the current readiness rules. Always runs in
 * fixture mode: no RPC, no reader, no balances, no signing. The manifest path is
 * not echoed, so the result does not depend on where the repository is checked
 * out.
 */
export async function evaluateReadinessFixture(
  manifest: MainnetManifest,
  fixture: MainnetReadinessFixture,
): Promise<MainnetReadinessReport> {
  const input = defaultMainnetReadinessInput(
    {
      rpcUrl: manifest.rpcUrl,
      networkPassphrase: manifest.networkPassphrase,
      contractId: manifest.contractId,
      manifestSource: "committed manifest",
      live: true,
      withBalances: false,
    },
    manifest,
  );
  return runMainnetReadiness({ ...input, fixture }, {});
}

export async function compareReadinessFixtures(
  manifest: MainnetManifest,
  beforeFixture: MainnetReadinessFixture,
  afterFixture: MainnetReadinessFixture,
  labels: { before?: string; after?: string } = {},
): Promise<ReadinessDiff> {
  const [before, after] = await Promise.all([
    evaluateReadinessFixture(manifest, beforeFixture),
    evaluateReadinessFixture(manifest, afterFixture),
  ]);
  return diffReadinessReports(before, after, labels);
}

const arrow = (c: ReadinessChange): string =>
  `${c.before ?? "absent"} -> ${c.after ?? "absent"}`;

/** Deterministic, host-independent text report. */
export function formatReadinessDiff(diff: ReadinessDiff): string {
  const lines: string[] = [
    "Sub Rosa — deployment readiness change report (offline)",
    `Before: ${diff.before.label} (${diff.before.passCount} pass, ${diff.before.warnCount} warn, ${diff.before.blockCount} block)`,
    `After:  ${diff.after.label} (${diff.after.passCount} pass, ${diff.after.warnCount} warn, ${diff.after.blockCount} block)`,
    "",
  ];

  const section = (title: string, rows: string[]) => {
    lines.push(`${title} (${rows.length})`);
    if (rows.length === 0) lines.push("  none");
    for (const row of rows) lines.push(`  - ${row}`);
    lines.push("");
  };

  section("New blockers", diff.newBlockers.map((c) => `${c.id} [${arrow(c)}]: ${c.message}`));
  section("Resolutions", diff.resolutions.map((c) => `${c.id} [${arrow(c)}]: ${c.message}`));
  section("New warnings", diff.newWarnings.map((c) => `${c.id} [${arrow(c)}]: ${c.message}`));
  section(
    "Missing evidence",
    diff.missingEvidence.map((m) => `${m.id} [${m.kind}]: ${m.detail}`),
  );
  section("New passing checks", diff.newChecks.map((c) => `${c.id}: ${c.message}`));

  lines.push(`Unchanged checks: ${diff.unchangedCount}`);
  lines.push(`Result: ${diff.regression ? "REGRESSION" : "NO REGRESSION"}`);
  return lines.join("\n");
}

/** JSON with a fixed key order and trailing newline, safe to diff in review. */
export function formatReadinessDiffJson(diff: ReadinessDiff): string {
  return `${JSON.stringify(diff, null, 2)}\n`;
}
