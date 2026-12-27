// The generated catalogue's agent-facing view (#77): get_ctx_api's `tools`
// section. Nothing here is hand-authored prose — it is the same artifact the
// panel and Monaco read, formatted for an LLM to plan a call from.
//
// The full list is ~320 KB of text, so the section is a search: no query gives
// the ids grouped by category, a query gives matching tools with their params.

import type { CatalogueEntry } from "../generated/tool-catalogue.ts";
import { TOOL_CATALOGUE, TOOL_CATALOGUE_VERSION } from "../generated/tool-catalogue.ts";

export const CATALOGUE_LIMIT = 40;

export function catalogueCategories(): string[] {
  return [...new Set(TOOL_CATALOGUE.map((entry) => entry.category))].sort();
}

/** One tool as the agent sees it: the call shape, then the caveat. */
export function formatEntry(entry: CatalogueEntry): string {
  const params = entry.params.map((param) => {
    const required = param.required ? "*" : "";
    const kind =
      param.options !== undefined && param.options.length > 0
        ? `${param.kind}: ${param.options.join("|")}`
        : param.kind === "input"
          ? `input(${param.dataKind ?? "bytes"})`
          : (param.scalar ?? param.kind);
    return `${param.name}${required} (${kind})`;
  });
  const badge = entry.unvalidated ? " [unvalidated: manifest has a placeholder default]" : "";
  return [
    `${entry.id} — ${entry.summary}${badge}`,
    `  ${entry.category}${entry.subcategory !== undefined ? ` / ${entry.subcategory}` : ""} · params: ${params.join(", ") || "(none)"}`,
  ].join("\n");
}

export interface CatalogueHit {
  total: number;
  shown: number;
  entries: CatalogueEntry[];
}

/** Case-insensitive substring match over id, summary and category. */
export function searchCatalogue(
  query: string,
  category?: string,
  limit = CATALOGUE_LIMIT,
): CatalogueHit {
  const needle = query.trim().toLowerCase();
  const scoped =
    category === undefined
      ? TOOL_CATALOGUE
      : TOOL_CATALOGUE.filter((entry) => entry.category === category);
  const matches = scoped.filter(
    (entry) =>
      needle === "" ||
      entry.id.includes(needle) ||
      entry.summary.toLowerCase().includes(needle) ||
      entry.category.toLowerCase().includes(needle) ||
      (entry.subcategory ?? "").toLowerCase().includes(needle),
  );
  // An exact id is the first answer: "slope" should not open on
  // "add_surface_information" just because its summary mentions slope.
  matches.sort((a, b) => {
    const rank = (entry: CatalogueEntry) =>
      entry.id === needle ? 0 : entry.id.startsWith(needle) ? 1 : entry.id.includes(needle) ? 2 : 3;
    return rank(a) - rank(b) || a.id.localeCompare(b.id);
  });
  return {
    total: matches.length,
    shown: Math.min(matches.length, limit),
    entries: matches.slice(0, limit),
  };
}

/** Edit-distance (Levenshtein) between two strings. */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** When a query matches nothing, return up to `limit` catalogue entries whose
 *  id is closest by edit distance (within a loose threshold). Turns a dead end
 *  into "did you mean X/Y/Z?" so the caller can tell whether the catalogue is
 *  empty or the keyword is just wrong (works across languages/aliases too). */
export function closestMatches(
  query: string,
  entries: CatalogueEntry[],
  limit = 3,
): CatalogueEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const threshold = Math.max(2, needle.length);
  const scored = entries.map((entry) => ({
    entry,
    dist: levenshtein(needle, entry.id.toLowerCase()),
  }));
  scored.sort((x, y) => x.dist - y.dist || x.entry.id.localeCompare(y.entry.id));
  return scored
    .filter((x) => x.dist <= threshold)
    .slice(0, limit)
    .map((x) => x.entry);
}

const SAFETY = [
  "A Tool can only touch /work (pass raster/vector bytes as ArrayBuffer, or a /work path, or an http(s) URL).",
  "Outputs are capped: 50 files and 256 MiB per run, stdout at 64 KiB with a truncation line.",
  "There is no security sandbox: a tool is native code in the worker, and it reads whatever URL you hand it.",
  "Params are strict: unknown keys, out-of-range enum values and string-where-number-expected are errors, never coerced.",
  "In-place tools (inplace_add, …) cannot be used through ctx.tool: their result never leaves the guest. Copy to a new output instead.",
];

/** The `tools` section of get_ctx_api. */
export function catalogueSection(query?: string, category?: string): string {
  const header = `# ctx.tool — ${TOOL_CATALOGUE.length} tools (geolibre-wasm ${TOOL_CATALOGUE_VERSION})

ctx.tool(id, params) runs one tool from the catalogue; params are the tool's manifest.
Example: const slope = await ctx.tool("slope", { input: demBytes, units: "degrees" });

## Safety
${SAFETY.map((line) => `- ${line}`).join("\n")}
`;
  if (query === undefined && category === undefined) {
    const byCategory = new Map<string, string[]>();
    for (const entry of TOOL_CATALOGUE) {
      const ids = byCategory.get(entry.category) ?? [];
      ids.push(entry.id);
      byCategory.set(entry.category, ids);
    }
    const listing = [...byCategory.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, ids]) => `## ${name} (${ids.length})\n${ids.join(", ")}`)
      .join("\n\n");
    return `${header}\n# Every id, by category — pass query (and category) to get params\n\n${listing}`;
  }
  const hit = searchCatalogue(query ?? "", category);
  if (hit.total === 0) {
    const scoped =
      category === undefined
        ? TOOL_CATALOGUE
        : TOOL_CATALOGUE.filter((e) => e.category === category);
    const hint = closestMatches(query ?? "", scoped, 3);
    const closest =
      hint.length > 0 ? `\n\nClosest matches: ${hint.map((e) => e.id).join(", ")}` : "";
    return `${header}\nno tool matches "${query ?? ""}"${category !== undefined ? ` in ${category}` : ""}. Categories: ${catalogueCategories().join(", ")}${closest}`;
  }
  const more =
    hit.shown < hit.total ? `\n\n(${hit.total - hit.shown} more match; narrow the query)` : "";
  return `${header}\n# ${hit.total} match${hit.total === 1 ? "" : "es"}${category !== undefined ? ` in ${category}` : ""}\n\n${hit.entries.map(formatEntry).join("\n\n")}${more}`;
}
