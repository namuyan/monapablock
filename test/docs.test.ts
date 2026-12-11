import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { API_MD, BEGIN, END, renderMethods } from "../scripts/api-doc.ts";
import { buildMethods, DEPRECATED_METHODS } from "../src/api/methods/index.ts";

// biome pads the tables; compare without the padding
const norm = (s: string) =>
  s
    .replace(/-{3,}/g, "---")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();

test("docs/API.md: the method reference is generated from ui/lib/rpc-methods.js", () => {
  const doc = readFileSync(API_MD, "utf8");
  const section = doc.slice(doc.indexOf(BEGIN) + BEGIN.length, doc.indexOf(END));
  assert.equal(norm(section), norm(renderMethods()), "run node scripts/api-doc.ts");
});

test("docs/API.md: every method of the server is described", () => {
  const doc = readFileSync(API_MD, "utf8");
  const deprecated = new Set<string>(DEPRECATED_METHODS);
  for (const name of buildMethods().keys()) {
    if (deprecated.has(name)) assert.ok(doc.includes(`\`${name}\``), name);
    else assert.ok(doc.includes(`#### \`${name}\``), name);
  }
});
