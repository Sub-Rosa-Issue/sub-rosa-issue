// Copyright (c) 2026 Sub Rosa contributors
import {
  APPRAISAL_MODEL,
  appraise,
  parseAppraisalRequest,
  type Appraisal,
  type AppraisalRequest,
} from "./appraisal.js";

export const APPRAISAL_EXAMPLE_CATALOG_VERSION = 1;

export interface AppraisalExampleCase {
  id: string;
  title: string;
  description: string;
  request: AppraisalRequest;
}

export interface AppraisalExampleCatalog {
  version: typeof APPRAISAL_EXAMPLE_CATALOG_VERSION;
  cases: AppraisalExampleCase[];
}

export interface GeneratedAppraisalExample {
  id: string;
  title: string;
  description: string;
  request: AppraisalRequest;
  appraisal: Appraisal;
}

export interface AppraisalExampleOutputs {
  json: string;
  markdown: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseAppraisalExampleCatalog(raw: unknown): AppraisalExampleCatalog {
  if (!isRecord(raw) || raw.version !== APPRAISAL_EXAMPLE_CATALOG_VERSION) {
    throw new Error(`catalog version must be ${APPRAISAL_EXAMPLE_CATALOG_VERSION}`);
  }
  if (!Array.isArray(raw.cases)) {
    throw new Error("catalog cases must be an array");
  }

  const ids = new Set<string>();
  const cases = raw.cases.map((entry, index): AppraisalExampleCase => {
    if (!isRecord(entry)) {
      throw new Error(`catalog case ${index} must be an object`);
    }
    if (
      typeof entry.id !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id)
    ) {
      throw new Error(`catalog case ${index} has an invalid id`);
    }
    if (ids.has(entry.id)) {
      throw new Error(`duplicate appraisal example case id: ${entry.id}`);
    }
    ids.add(entry.id);
    if (typeof entry.title !== "string" || entry.title.trim() === "") {
      throw new Error(`catalog case ${entry.id} needs a title`);
    }
    if (typeof entry.description !== "string" || entry.description.trim() === "") {
      throw new Error(`catalog case ${entry.id} needs a description`);
    }

    return {
      id: entry.id,
      title: entry.title,
      description: entry.description,
      request: parseAppraisalRequest(entry.request),
    };
  });

  return { version: APPRAISAL_EXAMPLE_CATALOG_VERSION, cases };
}

export function generateAppraisalExamples(rawCatalog: unknown): AppraisalExampleOutputs {
  const catalog = parseAppraisalExampleCatalog(rawCatalog);
  const cases: GeneratedAppraisalExample[] = catalog.cases.map((example) => ({
    ...example,
    appraisal: appraise(example.request),
  }));
  const document = {
    catalogVersion: catalog.version,
    model: APPRAISAL_MODEL,
    cases,
  };
  return {
    json: `${JSON.stringify(document, null, 2)}\n`,
    markdown: renderMarkdown(cases),
  };
}

function renderMarkdown(cases: GeneratedAppraisalExample[]): string {
  const rows = cases.map((example) => {
    const attrs = example.request.attributes ?? {};
    const score = (value: number | undefined) =>
      value === undefined ? "50 (default)" : String(value);
    return [
      example.id,
      example.title,
      example.request.category ?? "default",
      example.request.basePrice.toFixed(2),
      score(attrs.quality),
      score(attrs.demand),
      score(attrs.scarcity),
      score(attrs.risk),
      example.appraisal.fairValue.toFixed(2),
      `${example.appraisal.low.toFixed(2)}–${example.appraisal.high.toFixed(2)}`,
      example.appraisal.confidence.toFixed(2),
      example.appraisal.suggestedMaxBid.toFixed(2),
    ].map(escapeTableCell);
  });
  const lines = [
    "# Generated appraisal examples",
    "",
    `Catalog version: ${APPRAISAL_EXAMPLE_CATALOG_VERSION} · Model: \`${APPRAISAL_MODEL}\``,
    "",
    "Values are generated locally from the validated fixture requests. No payment or network service is used.",
    "",
    "| Case ID | Example | Category | Base (USDC) | Quality | Demand | Scarcity | Risk | Fair value (USDC) | Range (USDC) | Confidence | Suggested max (USDC) |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map((row) => `| ${row.join(" | ")} |`),
    "",
  ];
  return lines.join("\n");
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function changedAppraisalExampleCases(
  expectedJson: string,
  actualJson: string,
  expectedMarkdown: string,
  actualMarkdown: string,
): string[] {
  const changed = new Set<string>();
  try {
    const expected = JSON.parse(expectedJson) as { cases?: GeneratedAppraisalExample[] };
    const actual = JSON.parse(actualJson) as { cases?: GeneratedAppraisalExample[] };
    const expectedCases = new Map((expected.cases ?? []).map((item) => [item.id, item]));
    const actualCases = new Map((actual.cases ?? []).map((item) => [item.id, item]));
    for (const id of new Set([...expectedCases.keys(), ...actualCases.keys()])) {
      if (stableJson(expectedCases.get(id)) !== stableJson(actualCases.get(id))) {
        changed.add(id);
      }
    }
  } catch {
    changed.add("JSON output");
  }

  const expectedRows = new Map(markdownRows(expectedMarkdown));
  const actualRows = new Map(markdownRows(actualMarkdown));
  for (const id of new Set([...expectedRows.keys(), ...actualRows.keys()])) {
    if (expectedRows.get(id) !== actualRows.get(id)) changed.add(id);
  }
  if (
    changed.size === 0 &&
    (expectedJson !== actualJson || expectedMarkdown !== actualMarkdown)
  ) {
    changed.add("generated document");
  }
  return [...changed].sort();
}

function markdownRows(markdown: string): Array<[string, string]> {
  return markdown
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .slice(2)
    .map((line) => {
      const id = line.split("|")[1]?.trim() ?? "";
      return [id, line] as [string, string];
    })
    .filter(([id]) => id !== "");
}
