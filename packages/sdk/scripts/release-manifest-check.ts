import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateReleaseManifest } from "../src/mainnet-manifest.js";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const manifestPath = argument("--manifest");
const fixtureDir = argument("--fixture");
if (!manifestPath || !fixtureDir) {
  console.error("usage: release-manifest-check --manifest <path> --fixture <directory>");
  process.exit(2);
}

let manifest: unknown;
try {
  manifest = JSON.parse(readFileSync(resolve(manifestPath), "utf8"));
} catch (error) {
  console.error(`manifest: cannot read ${manifestPath}`);
  process.exit(2);
}

const result = validateReleaseManifest(manifest, resolve(fixtureDir));
for (const diagnostic of result.diagnostics) {
  console.log(`${diagnostic.kind}\t${diagnostic.path}\t${diagnostic.message}`);
}
if (result.ok) {
  console.log("ok");
  process.exit(0);
}
process.exit(1);
