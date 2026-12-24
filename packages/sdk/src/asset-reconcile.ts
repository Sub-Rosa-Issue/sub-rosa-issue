// SPDX-License-Identifier: MIT
import { normalizeError } from "@sub-rosa/logging/errors";

import {
  AssetConfigError,
  validateAssetConfig,
  type AssetType,
} from "./asset-config.js";

/**
 * Named asset configuration fixture supplied by a service (e.g. web, agent,
 * appraisal) for offline reconciliation.
 */
export interface NamedAssetFixture {
  readonly source: string;
  readonly config: unknown;
}

/**
 * Canonical, metadata-free projection of a validated asset configuration.
 * Unrelated metadata is intentionally omitted from all reconciliation reports.
 */
export interface CanonicalAssetDeclaration {
  readonly source: string;
  readonly type: AssetType;
  readonly code: string | null;
  readonly issuer: string | null;
  readonly contractId: string | null;
  readonly decimals: number | null;
  readonly canonicalIdentity: string;
}

export type ReconciliationField =
  | "code"
  | "type"
  | "issuer"
  | "contractId"
  | "decimals";

export interface AssetMissingFinding {
  readonly code: string;
  readonly field: ReconciliationField;
  readonly missingSources: readonly string[];
  readonly presentSources: readonly string[];
}

export interface AssetConflictFinding {
  readonly code: string;
  readonly field: Exclude<ReconciliationField, "code">;
  readonly values: Readonly<Record<string, readonly string[]>>;
}

export interface InvalidAssetFixture {
  readonly source: string;
  readonly field: string;
  readonly message: string;
}

export interface AssetCodeReconciliationGroup {
  readonly code: string;
  readonly status: "compatible" | "incomplete" | "incompatible";
  readonly sources: readonly string[];
  readonly declarations: readonly CanonicalAssetDeclaration[];
  readonly canonicalIdentities: readonly string[];
  readonly missing: readonly AssetMissingFinding[];
  readonly conflicts: readonly AssetConflictFinding[];
}

export type AssetReconciliationStatus =
  | "compatible"
  | "incomplete"
  | "incompatible";

export interface AssetReconciliationReport {
  readonly status: AssetReconciliationStatus;
  readonly compatible: boolean;
  readonly hasMissing: boolean;
  readonly sources: readonly string[];
  readonly groups: readonly AssetCodeReconciliationGroup[];
  readonly missing: readonly AssetMissingFinding[];
  readonly conflicts: readonly AssetConflictFinding[];
  readonly invalid: readonly InvalidAssetFixture[];
}

const MISSING_CODE_GROUP = "<missing-code>";

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildCanonicalIdentity(
  type: AssetType,
  contractId: string | null,
  issuer: string | null,
): string {
  if (type === "native") {
    return "native";
  }
  return `sac:${issuer ?? "<missing-issuer>"}:${contractId ?? "<missing-contractId>"}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize either an array of `{ source, config }` entries or a plain
 * `{ [source]: config }` object into a deterministically ordered fixture list.
 */
export function normalizeNamedAssetFixtures(
  input: unknown,
): NamedAssetFixture[] {
  if (Array.isArray(input)) {
    return input.map((entry, index) => {
      if (!isPlainObject(entry)) {
        return {
          source: `<entry-${index}>`,
          config: entry,
        };
      }
      const rawSource =
        typeof entry.source === "string" && entry.source.trim() !== ""
          ? entry.source.trim()
          : `<entry-${index}>`;
      const config = "config" in entry ? entry.config : entry;
      return { source: rawSource, config };
    });
  }

  if (isPlainObject(input)) {
    return Object.entries(input)
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([source, config]) => ({
        source: source.trim() || "<unnamed-source>",
        config,
      }));
  }

  throw new AssetConfigError(
    "fixtures",
    "expected an array of { source, config } objects or a { [source]: config } map",
  );
}

function compareField(
  code: string,
  field: Exclude<ReconciliationField, "code">,
  declarations: readonly CanonicalAssetDeclaration[],
  options: { reportMissingWhenAllAbsent?: boolean; applicableTypes?: readonly AssetType[] } = {},
): {
  missing: AssetMissingFinding | null;
  conflict: AssetConflictFinding | null;
} {
  const relevant = options.applicableTypes
    ? declarations.filter((d) => options.applicableTypes!.includes(d.type))
    : declarations;

  if (relevant.length === 0) {
    return { missing: null, conflict: null };
  }

  const missingSources: string[] = [];
  const presentSources: string[] = [];
  const byValue = new Map<string, string[]>();

  for (const decl of relevant) {
    const rawValue = decl[field];
    if (rawValue === null) {
      missingSources.push(decl.source);
      continue;
    }
    presentSources.push(decl.source);
    const key = String(rawValue);
    const list = byValue.get(key) ?? [];
    list.push(decl.source);
    byValue.set(key, list);
  }

  missingSources.sort(compareStrings);
  presentSources.sort(compareStrings);

  let missing: AssetMissingFinding | null = null;
  if (
    missingSources.length > 0 &&
    (presentSources.length > 0 || options.reportMissingWhenAllAbsent === true)
  ) {
    missing = {
      code,
      field,
      missingSources,
      presentSources,
    };
  }

  let conflict: AssetConflictFinding | null = null;
  if (byValue.size > 1) {
    const values: Record<string, readonly string[]> = {};
    for (const key of [...byValue.keys()].sort(compareStrings)) {
      values[key] = [...byValue.get(key)!].sort(compareStrings);
    }
    conflict = {
      code,
      field,
      values,
    };
  }

  return { missing, conflict };
}

/**
 * Offline reconciliation helper across named service asset fixtures.
 *
 * Reuses `validateAssetConfig` for every entry, compares canonical asset
 * identity (`native`, or `sac` by `issuer` and `contractId`) and `decimals`
 * per display code, separates missing declarations from conflicts, and omits
 * unrelated metadata from the returned report.
 */
export function reconcileAssetConfigs(
  fixtures: readonly NamedAssetFixture[],
): AssetReconciliationReport {
  const declarations: CanonicalAssetDeclaration[] = [];
  const invalid: InvalidAssetFixture[] = [];
  const seenSources = new Set<string>();

  for (let i = 0; i < fixtures.length; i += 1) {
    const entry = fixtures[i];
    if (!isPlainObject(entry)) {
      const source = `<entry-${i}>`;
      seenSources.add(source);
      invalid.push({
        source,
        field: "fixture",
        message: "fixture entry must be a non-null object with source and config",
      });
      continue;
    }

    const source =
      typeof entry.source === "string" && entry.source.trim() !== ""
        ? entry.source.trim()
        : `<entry-${i}>`;
    seenSources.add(source);

    if (typeof entry.source !== "string" || entry.source.trim() === "") {
      invalid.push({
        source,
        field: "source",
        message: "source name must be a non-empty string",
      });
      continue;
    }

    try {
      const validated = validateAssetConfig(entry.config);
      const code = validated.code ?? null;
      const issuer = validated.issuer ?? null;
      const contractId = validated.contractId ?? null;
      const decimals = validated.decimals ?? null;
      declarations.push({
        source,
        type: validated.type,
        code,
        issuer,
        contractId,
        decimals,
        canonicalIdentity: buildCanonicalIdentity(
          validated.type,
          contractId,
          issuer,
        ),
      });
    } catch (error) {
      if (error instanceof AssetConfigError) {
        invalid.push({
          source,
          field: error.field,
          message: error.message,
        });
      } else {
        invalid.push({
          source,
          field: "config",
          message: normalizeError(error).message,
        });
      }
    }
  }

  const grouped = new Map<string, CanonicalAssetDeclaration[]>();
  for (const decl of declarations) {
    const groupKey = decl.code ?? MISSING_CODE_GROUP;
    const list = grouped.get(groupKey) ?? [];
    list.push(decl);
    grouped.set(groupKey, list);
  }

  const groups: AssetCodeReconciliationGroup[] = [];
  const allMissing: AssetMissingFinding[] = [];
  const allConflicts: AssetConflictFinding[] = [];

  for (const code of [...grouped.keys()].sort(compareStrings)) {
    const groupDeclarations = [...grouped.get(code)!].sort((a, b) =>
      compareStrings(a.source, b.source),
    );
    const groupSources = [...new Set(groupDeclarations.map((d) => d.source))].sort(
      compareStrings,
    );
    const canonicalIdentities = [
      ...new Set(groupDeclarations.map((d) => d.canonicalIdentity)),
    ].sort(compareStrings);

    const groupMissing: AssetMissingFinding[] = [];
    const groupConflicts: AssetConflictFinding[] = [];

    if (code === MISSING_CODE_GROUP) {
      groupMissing.push({
        code,
        field: "code",
        missingSources: groupSources,
        presentSources: [],
      });
    }

    const typeCheck = compareField(code, "type", groupDeclarations);
    if (typeCheck.missing) groupMissing.push(typeCheck.missing);
    if (typeCheck.conflict) groupConflicts.push(typeCheck.conflict);

    const contractCheck = compareField(code, "contractId", groupDeclarations, {
      applicableTypes: ["sac"],
    });
    if (contractCheck.missing) groupMissing.push(contractCheck.missing);
    if (contractCheck.conflict) groupConflicts.push(contractCheck.conflict);

    const issuerCheck = compareField(code, "issuer", groupDeclarations, {
      applicableTypes: ["sac"],
      reportMissingWhenAllAbsent: false,
    });
    if (issuerCheck.missing) groupMissing.push(issuerCheck.missing);
    if (issuerCheck.conflict) groupConflicts.push(issuerCheck.conflict);

    const decimalsCheck = compareField(code, "decimals", groupDeclarations, {
      reportMissingWhenAllAbsent: true,
    });
    if (decimalsCheck.missing) groupMissing.push(decimalsCheck.missing);
    if (decimalsCheck.conflict) groupConflicts.push(decimalsCheck.conflict);

    const groupStatus: AssetReconciliationStatus =
      groupConflicts.length > 0
        ? "incompatible"
        : groupMissing.length > 0
          ? "incomplete"
          : "compatible";

    groups.push({
      code,
      status: groupStatus,
      sources: groupSources,
      declarations: groupDeclarations,
      canonicalIdentities,
      missing: groupMissing,
      conflicts: groupConflicts,
    });

    allMissing.push(...groupMissing);
    allConflicts.push(...groupConflicts);
  }

  invalid.sort((a, b) => compareStrings(a.source, b.source) || compareStrings(a.field, b.field));

  const compatible = invalid.length === 0 && allConflicts.length === 0;
  const hasMissing = allMissing.length > 0;
  const status: AssetReconciliationStatus = !compatible
    ? "incompatible"
    : hasMissing
      ? "incomplete"
      : "compatible";

  return {
    status,
    compatible,
    hasMissing,
    sources: [...seenSources].sort(compareStrings),
    groups,
    missing: allMissing,
    conflicts: allConflicts,
    invalid,
  };
}

/**
 * Render an asset reconciliation report as deterministic, human-readable text.
 */
export function formatAssetReconciliationReport(
  report: AssetReconciliationReport,
): string {
  const lines: string[] = [];
  lines.push(`Asset reconciliation status: ${report.status}`);
  lines.push(
    `Sources (${report.sources.length}): ${report.sources.length > 0 ? report.sources.join(", ") : "none"}`,
  );

  if (report.invalid.length > 0) {
    lines.push("");
    lines.push(`Invalid fixtures (${report.invalid.length}):`);
    for (const entry of report.invalid) {
      lines.push(`  - [${entry.source}] ${entry.field}: ${entry.message}`);
    }
  }

  if (report.groups.length > 0) {
    lines.push("");
    lines.push("Assets by display code:");
    for (const group of report.groups) {
      lines.push(`  - ${group.code}: ${group.status}`);
      for (const decl of group.declarations) {
        const decimalsText = decl.decimals === null ? "missing" : String(decl.decimals);
        lines.push(
          `      ${decl.source}: ${decl.canonicalIdentity} (decimals=${decimalsText})`,
        );
      }
      for (const conflict of group.conflicts) {
        const parts = Object.entries(conflict.values).map(
          ([value, sources]) => `${value} [${sources.join(", ")}]`,
        );
        lines.push(`      conflict on ${conflict.field}: ${parts.join(" vs ")}`);
      }
      for (const missing of group.missing) {
        const present =
          missing.presentSources.length > 0
            ? `; present in ${missing.presentSources.join(", ")}`
            : "";
        lines.push(
          `      missing ${missing.field} in ${missing.missingSources.join(", ")}${present}`,
        );
      }
    }
  }

  if (
    report.invalid.length === 0 &&
    report.conflicts.length === 0 &&
    report.missing.length === 0
  ) {
    lines.push("");
    lines.push("All service asset declarations match.");
  }

  return lines.join("\n");
}
