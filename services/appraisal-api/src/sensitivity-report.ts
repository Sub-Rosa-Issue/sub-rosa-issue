import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  APPRAISAL_ATTRIBUTE_KEYS,
  appraise,
  parseAppraisalRequest,
  type AppraisalAttributes,
  type AppraisalRequest,
} from "./appraisal.js";

export interface SensitivityRow {
  index: number;
  value: number;
  fairValue: number;
  low: number;
  high: number;
  confidence: number;
  suggestedMaxBid: number;
  differenceFromBaseline: number;
}

export interface SensitivityReport {
  attribute: keyof AppraisalAttributes;
  baseline: ReturnType<typeof appraise>;
  rows: SensitivityRow[];
}

export function sensitivityReport(
  baselineRaw: unknown,
  attribute: string,
  values: readonly unknown[],
): SensitivityReport {
  if (!(APPRAISAL_ATTRIBUTE_KEYS as readonly string[]).includes(attribute)) {
    throw new Error(`invalid attribute ${attribute}`);
  }
  if (values.length > 100) throw new Error("values list exceeds bounded maximum of 100");
  const baselineRequest = parseAppraisalRequest(baselineRaw);
  const baseline = appraise(baselineRequest);
  const rows = values.map((value, index) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
      throw new Error(`invalid value at row ${index}: expected 0..100`);
    }
    const attributes = { ...(baselineRequest.attributes ?? {}) };
    attributes[attribute as keyof AppraisalAttributes] = value;
    const request: AppraisalRequest = { ...baselineRequest, attributes };
    const appraisal = appraise(request);
    return {
      index,
      value,
      fairValue: appraisal.fairValue,
      low: appraisal.low,
      high: appraisal.high,
      confidence: appraisal.confidence,
      suggestedMaxBid: appraisal.suggestedMaxBid,
      differenceFromBaseline: Math.round((appraisal.suggestedMaxBid - baseline.suggestedMaxBid) * 100) / 100,
    };
  });
  return { attribute: attribute as keyof AppraisalAttributes, baseline, rows };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const baselinePath = argument("--baseline");
  const attribute = argument("--attribute");
  const valuesArg = argument("--values");
  if (!baselinePath || !attribute || !valuesArg) {
    console.error("usage: sensitivity-report --baseline <request.json> --attribute <name> --values <json-array>");
    process.exit(2);
  }
  try {
    const baselineRaw = JSON.parse(readFileSync(resolve(baselinePath), "utf8"));
    const values = JSON.parse(valuesArg) as unknown;
    if (!Array.isArray(values)) throw new Error("--values must be a JSON array");
    console.log(JSON.stringify(sensitivityReport(baselineRaw, attribute, values), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
