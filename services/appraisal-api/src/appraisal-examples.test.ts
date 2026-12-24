// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  changedAppraisalExampleCases,
  generateAppraisalExamples,
  parseAppraisalExampleCatalog,
} from "./appraisal-examples.js";

const catalogPath = fileURLToPath(
  new URL("../fixtures/appraisal-cases.v1.json", import.meta.url),
);

async function loadCatalog(): Promise<unknown> {
  return JSON.parse(await readFile(catalogPath, "utf8")) as unknown;
}

describe("appraisal example catalog", () => {
  test("rejects duplicate IDs and attributes outside the live request schema", async () => {
    const catalog = await loadCatalog() as {
      version: number;
      cases: Array<Record<string, unknown>>;
    };
    assert.throws(
      () => parseAppraisalExampleCatalog({
        ...catalog,
        cases: [catalog.cases[0], catalog.cases[0]],
      }),
      /duplicate appraisal example case id: default-attributes/,
    );
    const rejectedAttribute = structuredClone(catalog);
    rejectedAttribute.cases[0]!.request = {
      itemRef: "example://rejected",
      basePrice: 100,
      attributes: { rarity: 90 },
    };
    assert.throws(
      () => parseAppraisalExampleCatalog(rejectedAttribute),
      /request contains unknown fields/,
    );
  });

  test("generates stable outputs from parser-validated cases", async () => {
    const catalog = await loadCatalog();
    const first = generateAppraisalExamples(catalog);
    const second = generateAppraisalExamples(catalog);
    assert.deepEqual(first, second);
    assert.match(first.markdown, /category-spectrum/);
    assert.match(first.markdown, /50 \(default\)/);
    assert.equal(JSON.parse(first.json).cases.length, 13);
  });

  test("check comparison names an edited case without changing the source text", async () => {
    const generated = generateAppraisalExamples(await loadCatalog());
    const editedJson = generated.json.replace(
      /"id": "quality-only"/,
      '"id": "quality-edited"',
    );
    const editedMarkdown = generated.markdown.replace(
      "| quality-only |",
      "| quality-edited |",
    );
    const before = editedJson;
    assert.deepEqual(
      changedAppraisalExampleCases(
        generated.json,
        editedJson,
        generated.markdown,
        editedMarkdown,
      ),
      ["quality-edited", "quality-only"],
    );
    assert.equal(editedJson, before);
  });

  test("CLI check mode identifies edited outputs and leaves them untouched", async () => {
    const generated = generateAppraisalExamples(await loadCatalog());
    const outputDir = await mkdtemp(resolve(tmpdir(), "appraisal-examples-"));
    const jsonPath = resolve(outputDir, "appraisal-examples.json");
    const markdownPath = resolve(outputDir, "appraisal-examples.md");
    const editedMarkdown = generated.markdown.replace(
      "| quality-only |",
      "| quality-only | Changed by hand |",
    );
    await writeFile(jsonPath, generated.json);
    await writeFile(markdownPath, editedMarkdown);
    try {
      const scriptPath = fileURLToPath(
        new URL("../scripts/generate-appraisal-examples.ts", import.meta.url),
      );
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", scriptPath, "--check", "--output-dir", outputDir],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /quality-only/);
      assert.equal(await readFile(markdownPath, "utf8"), editedMarkdown);
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });
});
