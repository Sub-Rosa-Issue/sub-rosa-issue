// Copyright (c) 2026 Sub Rosa contributors
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TraceComparePanel } from "./TraceComparePanel";

test("trace comparison offers two local fixture pickers and a local-only notice", () => {
  const html = renderToStaticMarkup(createElement(TraceComparePanel));

  assert.match(html, /Trace A/);
  assert.match(html, /Trace B/);
  assert.equal((html.match(/type="file"/g) ?? []).length, 2);
  assert.match(html, /nothing is uploaded/);
  assert.match(html, /Choose a valid trace for both slots/);
});

test("trace comparison source defines a navigable tab list", () => {
  const source = readSource("TraceComparePanel.tsx");
  assert.match(source, /role="tablist"/);
  assert.match(source, /role="tab"/);
  assert.match(source, /role="tabpanel"/);
  assert.match(source, /GROUP_ORDER/);
});

function readSource(name: string): string {
  return readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
}
