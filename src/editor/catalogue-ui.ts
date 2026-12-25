// Pure helpers for the catalogue's editor surfaces (#77), kept out of the
// .tsx/.ts modules that pull React or Monaco so the tests can import them.

import type { CatalogueEntry } from "../generated/tool-catalogue.ts";

/** `ctx.tool("slope` typed up to the cursor → the partial id, or null when the
 *  cursor is not inside a ctx.tool(…) string literal. */
export function toolLiteralPrefix(line: string, column: number): string | null {
  const before = line.slice(0, column - 1);
  // The quote may not be typed yet: `ctx.tool(` completes every id.
  const opened = /ctx\.tool\(\s*(?:["'`]([^"'`]*))?$/.exec(before);
  if (opened === null) return null;
  return opened[1] ?? "";
}

/** The call skeleton inserted into the script: required params first, every
 *  input as a TODO comment so the placeholder cannot be run by accident. */
export function callSkeleton(entry: CatalogueEntry): string {
  const params: string[] = [];
  for (const param of entry.params) {
    if (param.name === "output") continue; // the adapter injects it
    if (param.kind === "input") {
      const what = param.dataKind ?? "bytes";
      params.push(`  // ${param.name}: ${what} bytes — e.g. ctx.raster.load(item) → .data`);
      params.push(`  ${param.name}: undefined, // TODO: ${what} bytes`);
      continue;
    }
    if (param.required) {
      if (param.options !== undefined && param.options.length > 0) {
        params.push(`  ${param.name}: "${param.options[0]}",`);
      } else if (param.kind === "enum") {
        params.push(`  ${param.name}: "", // one of the manifest's options`);
      } else if (param.scalar === "integer" || param.scalar === "float") {
        params.push(`  ${param.name}: 0,`);
      } else if (param.kind === "bool" || param.scalar === "boolean") {
        params.push(`  ${param.name}: false,`);
      } else {
        params.push(`  ${param.name}: "",`);
      }
    }
  }
  return `const result = await ctx.tool("${entry.id}", {\n${params.join("\n")}${params.length > 0 ? "\n" : ""}});`;
}

