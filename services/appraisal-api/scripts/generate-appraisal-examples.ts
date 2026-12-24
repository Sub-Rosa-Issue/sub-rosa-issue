// Copyright (c) 2026 Sub Rosa contributors
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { writeData } from "@sub-rosa/logging";

import {
  changedAppraisalExampleCases,
  generateAppraisalExamples,
} from "../src/appraisal-examples.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const catalogPath = resolve(root, "fixtures/appraisal-cases.v1.json");

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const outputDirIndex = process.argv.indexOf("--output-dir");
  const outputDir = outputDirIndex < 0
    ? resolve(root, "docs/generated")
    : resolve(process.cwd(), process.argv[outputDirIndex + 1] ?? "");
  const jsonPath = resolve(outputDir, "appraisal-examples.json");
  const markdownPath = resolve(outputDir, "appraisal-examples.md");
  const catalog = JSON.parse(await readFile(catalogPath, "utf8")) as unknown;
  const generated = generateAppraisalExamples(catalog);

  if (!check) {
    await mkdir(outputDir, { recursive: true });
    await Promise.all([
      writeFile(jsonPath, generated.json),
      writeFile(markdownPath, generated.markdown),
    ]);
    writeData("Generated appraisal examples.");
    return;
  }

  let actualJson = "";
  let actualMarkdown = "";
  try {
    [actualJson, actualMarkdown] = await Promise.all([
      readFile(jsonPath, "utf8"),
      readFile(markdownPath, "utf8"),
    ]);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      process.stderr.write(
        "Generated appraisal examples are missing; run pnpm --filter @sub-rosa/appraisal-api examples.\n",
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  const changedCases = changedAppraisalExampleCases(
    generated.json,
    actualJson,
    generated.markdown,
    actualMarkdown,
  );
  if (changedCases.length > 0) {
    process.stderr.write(
      `Appraisal examples are out of date or edited: ${changedCases.join(", ")}. Run pnpm --filter @sub-rosa/appraisal-api examples.\n`,
    );
    process.exitCode = 1;
    return;
  }
  writeData("Appraisal examples are up to date.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
