// Drift guard (docs/worker-protocol.md §4): docs/ctx-api.md is the pinned v1
// contract, so every member a ```ts fence in it declares must exist in
// src/editor/ctx.d.ts (and ctx.d.ts must not declare a type the doc never
// names). The guard reads the doc's own blocks instead of a hand-kept list:
// adding a pinned member to the doc without implementing it fails here, which
// is exactly the drift #37 was about.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const doc = readFileSync(new URL("../docs/ctx-api.md", import.meta.url), "utf8");
const dts = readFileSync(new URL("../src/editor/ctx.d.ts", import.meta.url), "utf8");

/** Pinned shapes the worker deliberately does not implement yet. The doc block
 *  for each must say "not in v1" — a silent gap is drift, a declared one is a
 *  schedule. `"*"` defers the whole interface. */
const deferred: Record<string, readonly string[]> = {
  // docs/ctx-api.md §4 — reserved for the vector-layer slice.
  VectorApi: ["*"],
  // docs/ctx-api.md §2 — v1 ships search(); the item/asset helpers are pinned
  // shape only (ctx.raster.window(item) resolves the asset internally).
  StacApi: ["item", "asset"],
};

interface Declaration {
  kind: "interface" | "type";
  name: string;
  body: string;
  members: Set<string>;
}

/** Strip comments so a commented-out member cannot pass for a declared one. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

/** Member names at the top level of an interface body: nested object types and
 *  parameter lists are blanked so `q`, `bbox` in `search(q: { bbox: … })` do
 *  not count as members of the interface. */
function membersOf(body: string): Set<string> {
  let braces = 0;
  let parens = 0;
  let skeleton = "";
  for (const char of body) {
    if (char === "{") {
      braces += 1;
      skeleton += " ";
    } else if (char === "}") {
      braces = Math.max(0, braces - 1);
      skeleton += " ";
    } else if (char === "(") {
      parens += 1;
      skeleton += " ";
    } else if (char === ")") {
      parens = Math.max(0, parens - 1);
      skeleton += " ";
    } else {
      skeleton += braces === 0 && parens === 0 ? char : " ";
    }
  }
  return new Set(
    [...skeleton.matchAll(/([A-Za-z_$][\w$]*)\s*\??\s*(?:\(|:)/g)].map((match) => match[1]!),
  );
}

function declarations(source: string): Declaration[] {
  const text = stripComments(source);
  const found: Declaration[] = [];
  for (const match of text.matchAll(/\b(interface|type)\s+([A-Za-z_$][\w$]*)/g)) {
    const kind = match[1] as "interface" | "type";
    const start = match.index + match[0].length;
    if (kind === "type") {
      const end = text.indexOf(";", start);
      found.push({
        kind,
        name: match[2]!,
        body: text.slice(start, end < 0 ? undefined : end),
        members: new Set(),
      });
      continue;
    }
    const open = text.indexOf("{", start);
    if (open < 0) continue;
    let depth = 0;
    let close = open;
    for (; close < text.length; close++) {
      if (text[close] === "{") depth += 1;
      else if (text[close] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const body = text.slice(open + 1, close);
    found.push({ kind, name: match[2]!, body, members: membersOf(body) });
  }
  return found;
}

const docDecls = declarations(
  [...doc.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!).join("\n"),
);
const dtsDecls = declarations(dts);
const byName = (list: Declaration[], name: string): Declaration | undefined =>
  list.find((declaration) => declaration.name === name);

/** The `## ` section that declares an interface (for its Status line). */
function sectionOf(name: string): string {
  return doc.split(/^## /m).find((section) => section.includes(`interface ${name}`)) ?? "";
}

const errorCodes = [
  "INVALID_INPUT",
  "NOT_FOUND",
  "NETWORK",
  "RANGE_UNSUPPORTED",
  "DECODE",
  "TOOL_FAILED",
  "PLUGIN_TRAP",
  "OPONEO_AUTH",
  "QUOTA",
  "CANCELED",
  "INTERNAL",
  "UNSUPPORTED",
  "EMPTY_RESULT",
];

describe("ctx.d.ts drift guard", () => {
  it("parses the pinned doc blocks", () => {
    // Guards against the guard: if the parser stops seeing the doc, every
    // assertion below passes vacuously.
    expect(docDecls.length).toBeGreaterThan(15);
    expect(byName(docDecls, "RasterApi")?.members).toEqual(
      new Set(["window", "load", "open", "readBand", "stats", "writeCOG"]),
    );
  });

  it("implements every member the pinned doc declares", () => {
    for (const declared of docDecls) {
      const implemented = byName(dtsDecls, declared.name);
      const deferredMembers = deferred[declared.name];
      if (implemented === undefined) {
        expect(
          deferredMembers,
          `docs/ctx-api.md declares ${declared.name}, ctx.d.ts does not`,
        ).toBeDefined();
        expect(
          sectionOf(declared.name),
          `${declared.name} is absent from ctx.d.ts but its doc section does not say "not in v1"`,
        ).toContain("not in v1");
        continue;
      }
      if (deferredMembers?.includes("*")) {
        expect(sectionOf(declared.name), `${declared.name} is deferred`).toContain("not in v1");
        continue;
      }
      for (const member of declared.members) {
        if (deferredMembers?.includes(member)) continue;
        expect(
          implemented.members.has(member),
          `docs/ctx-api.md pins ${declared.name}.${member}, ctx.d.ts does not declare it`,
        ).toBe(true);
      }
    }
    // The doc's deferred members must actually be documented as missing.
    for (const [name, members] of Object.entries(deferred)) {
      if (members.includes("*")) continue;
      expect(sectionOf(name), `${name}'s deferral is not recorded in the doc`).toContain(
        "not in v1",
      );
    }
  });

  it("declares every type alias the pinned doc names", () => {
    for (const declared of docDecls.filter((declaration) => declaration.kind === "type")) {
      expect(
        byName(dtsDecls, declared.name),
        `docs/ctx-api.md declares type ${declared.name}, ctx.d.ts does not`,
      ).toBeDefined();
    }
  });

  it("keeps the pinned CtxErrorCode union intact", () => {
    for (const code of errorCodes) {
      expect(dts, `missing error code in ctx.d.ts: ${code}`).toContain(code);
      expect(doc, `missing error code in docs/ctx-api.md: ${code}`).toContain(code);
    }
  });

  it("declares nothing outside the pinned doc", () => {
    expect(dtsDecls.length).toBeGreaterThan(0);
    for (const declared of dtsDecls) {
      expect(
        doc,
        `ctx.d.ts declares "${declared.name}" which docs/ctx-api.md never names`,
      ).toContain(declared.name);
    }
  });
});
