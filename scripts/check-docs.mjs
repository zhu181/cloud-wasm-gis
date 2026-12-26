#!/usr/bin/env node
// Docs ↔ code drift check (#83, #84): fails when `docs/ctx-api.md` and the
// declarations the editor and worker use (`src/editor/ctx.d.ts`) disagree
// about what `ctx` is.
//
// The bar #83 set is "generated reference + executed examples is the only
// documentation that cannot silently rot". The examples half is
// tests/examples.spec.ts; this is the reference half. Two checks, both cheap
// and both exact:
//
//   1. Every namespace on `interface Ctx` (`log`, `stac`, `raster`, `map`,
//      `run`, `plugin`, `openeo`) has a `## N.` section in the doc, and every
//      `## N.` section names a namespace that still exists. A removed API with
//      a stale section, or a new API with no section, both fail.
//   2. Every `ctx.<ns>.<member>` call the doc shows as a heading line or in a
//      `### ctx.<ns>.<member>` sub-heading exists on the corresponding
//      interface. (Signatures are prose; member existence is the fact that
//      actually rots.)
//
// Exit 1 with a list of mismatches. No network, no dependencies, no build step.

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const docPath = join(root, "docs", "ctx-api.md");
const dtsPath = join(root, "src", "editor", "ctx.d.ts");

const doc = await readFile(docPath, "utf8");
const dts = await readFile(dtsPath, "utf8");

const problems = [];

/** `interface Ctx`'s namespace properties. */
function ctxNamespaces(source) {
  const block = /interface Ctx \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
  return [...block.matchAll(/readonly ([a-zA-Z]+): [A-Z][A-Za-z]*Api/g)].map((m) => m[1]);
}

/** The members of `interface <Name>Api`, from its block. */
function apiMembers(source, name) {
  const block = new RegExp(`interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(source)?.[1] ?? "";
  const members = new Set();
  for (const line of block.split("\n")) {
    // `  member(`, `  member:`, `  readonly member(`.
    const match = /^\s{2}(?:readonly )?([a-zA-Z][A-Za-z0-9]*)\s*[(:]/.exec(line);
    if (match) members.add(match[1]);
  }
  return members;
}

const namespaces = ctxNamespaces(dts);
if (namespaces.length === 0) problems.push("src/editor/ctx.d.ts: could not parse `interface Ctx`");

// --- check 1: namespaces ↔ numbered sections ---------------------------------
// `ctx.log` has no section of its own: it is documented inside §9 ("Errors,
// memory, `log`"), whose interface block is the LogApi. Pin that mapping here
// rather than loosening the rule for everyone.
const SECTION_ALIAS = { log: ["9"] };

const sectionOf = {}; // namespace → section heading, when the heading names it
for (const match of doc.matchAll(/^## (\d+[a-z]?)\. .*$/gm)) {
  const heading = match[0];
  const number = match[1];
  for (const [ns, numbers] of Object.entries(SECTION_ALIAS)) {
    if (numbers.includes(number)) (sectionOf[ns] ??= []).push(heading.slice(3));
  }
  // A heading belongs to a namespace when it names `ctx.<ns>` or the bare name
  // in backticks — "## 5. `ctx.run` / `ctx.plugin` …" belongs to both.
  const mentioned = [...heading.matchAll(/ctx\.([a-z]+)/g)].map((m) => m[1]);
  for (const ns of mentioned) {
    (sectionOf[ns] ??= []).push(heading.slice(3));
  }
}
for (const ns of namespaces) {
  if (sectionOf[ns] === undefined)
    problems.push(`docs/ctx-api.md: no "## N. …" section documents ctx.${ns}`);
}
// A section may document a namespace deliberately absent from v1 — §4 says so
// in as many words ("Status: not in v1"). That is a reservation, not drift.
const reserved = new Set();
for (const match of doc.matchAll(
  /^## (\d+[a-z]?)\. `ctx\.([a-z]+)`([\s\S]*?)(?=^## |(?![\s\S]))/gm,
)) {
  if (/Status: not in v1/.test(match[3])) reserved.add(match[2]);
}
for (const [ns, headings] of Object.entries(sectionOf)) {
  if (namespaces.includes(ns) || reserved.has(ns)) continue;
  problems.push(
    `docs/ctx-api.md: ${headings[0]} documents ctx.${ns}, which interface Ctx no longer has`,
  );
}

// --- check 2: documented members exist ---------------------------------------
// The doc's member sections are `### ctx.<ns>.<member>` headings, and a few
// `ctx.<ns>.<member>` forms in prose. Only the headings are treated as claims:
// prose mentions can be historical notes about removed APIs.
const CAPITALISED = /^[A-Z]/;
for (const match of doc.matchAll(/^###+ ctx\.([a-z]+)\.([a-zA-Z0-9]+)/gm)) {
  const [, ns, member] = match;
  if (!namespaces.includes(ns)) continue; // reported by check 1
  const apiName = `${ns[0].toUpperCase()}${ns.slice(1)}Api`;
  const members = apiMembers(dts, apiName);
  if (!members.has(member) && !CAPITALISED.test(member)) {
    problems.push(
      `docs/ctx-api.md: ctx.${ns}.${member} is documented but missing from interface ${apiName}`,
    );
  }
}

if (problems.length > 0) {
  console.error(`docs/ctx-api.md and src/editor/ctx.d.ts disagree (${problems.length}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `docs/ctx-api.md ↔ src/editor/ctx.d.ts: ${namespaces.length} namespaces, ${namespaces.map((ns) => `ctx.${ns}`).join(", ")} — in sync`,
);
