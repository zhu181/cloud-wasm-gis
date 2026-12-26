// Monaco setup (docs/worker-protocol.md §4): ctx.d.ts is injected as an extra
// lib on the TypeScript defaults, so the editor completes and checks scripts
// against the same declarations the worker implements. Hand-maintained file →
// one source of truth, guarded by tests/ctx-types.test.ts.
//
// Monaco is bundled (not the @monaco-editor/react CDN default): the app is a
// static, backend-free page and must not depend on a third-party CDN at
// runtime, and the acceptance spec forbids console errors.

import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/language/json/json.worker?worker";
import tsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import ctxDeclarations from "./ctx.d.ts?raw";
import { TOOL_CATALOGUE, type CatalogueEntry } from "../generated/tool-catalogue.ts";
import { toolLiteralPrefix } from "./catalogue-ui.ts";

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
  getWorker(_moduleId: string, label: string): Worker {
    if (label === "json") return new jsonWorker();
    if (label === "typescript" || label === "javascript") return new tsWorker();
    return new editorWorker();
  },
};

loader.config({ monaco });

/** Extra ambient declarations for the app-injected run inputs (M1 bridge). */
const RUN_INPUTS = `
declare const AOI: [west: number, south: number, east: number, north: number];
declare const SELECTED_ITEM_ID: string | null;
`;

const TOOL_BY_ID: ReadonlyMap<string, CatalogueEntry> = new Map(
  TOOL_CATALOGUE.map((entry) => [entry.id, entry]),
);

/** A tool's documentation: the summary, the manifest params, the caveats. */
function toolMarkdown(entry: CatalogueEntry): string {
  const params = entry.params.map((param) => {
    const kind =
      param.options !== undefined && param.options.length > 0
        ? param.options.join(" | ")
        : param.kind === "input"
          ? `bytes (${param.dataKind ?? "file"})`
          : (param.scalar ?? param.kind);
    return `- \`${param.name}\`${param.required ? " **(required)**" : ""} — ${param.description || kind}`;
  });
  const badge = entry.unvalidated
    ? "\n\n⚠️ **unvalidated** — this manifest carries a placeholder default; nobody has run it end to end."
    : "";
  return [
    `${entry.summary}${badge}`,
    `\n\n**${entry.category}**${entry.subcategory !== undefined ? ` / ${entry.subcategory}` : ""} · \`ctx.tool("${entry.id}", { … })\`${params.length > 0 ? `\n\n${params.join("\n")}` : ""}`,
  ].join("");
}

/** The catalogue in the editor (#77): every id completes inside ctx.tool(…),
 *  and the hover shows the manifest. The same artifact the panel and
 *  get_ctx_api read, so there is nothing to keep in sync by hand. */
function registerToolProviders(): void {
  for (const language of ["javascript", "typescript"]) {
    monaco.languages.registerCompletionItemProvider(language, {
      triggerCharacters: ['"', "'", "("],
      provideCompletionItems(model, position) {
        const line = model.getLineContent(position.lineNumber);
        const prefix = toolLiteralPrefix(line, position.column);
        if (prefix === null) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = new monaco.Range(
          position.lineNumber,
          word.startColumn,
          position.lineNumber,
          word.endColumn,
        );
        const matches = TOOL_CATALOGUE.filter((entry) =>
          prefix === "" ? true : entry.id.includes(prefix),
        ).slice(0, 200);
        return {
          suggestions: matches.map((entry) => ({
            label: entry.id,
            kind: monaco.languages.CompletionItemKind.Function,
            detail: `${entry.category}${entry.unvalidated ? " · unvalidated" : ""}`,
            documentation: { value: toolMarkdown(entry), isTrusted: false },
            insertText: entry.id,
            range,
            sortText: entry.unvalidated ? `1${entry.id}` : `0${entry.id}`,
          })),
        };
      },
    });

    monaco.languages.registerHoverProvider(language, {
      provideHover(model, position) {
        const line = model.getLineContent(position.lineNumber);
        const start = line.lastIndexOf("ctx.tool(", position.column);
        if (start < 0) return null;
        const idMatch = /^ctx\.tool\(\s*["'`]([^"'`]+)["'`]/.exec(line.slice(start));
        const entry = idMatch?.[1] !== undefined ? TOOL_BY_ID.get(idMatch[1]) : undefined;
        if (entry === undefined) return null;
        return {
          range: new monaco.Range(
            position.lineNumber,
            start + 1,
            position.lineNumber,
            line.length + 1,
          ),
          contents: [{ value: toolMarkdown(entry) }],
        };
      },
    });
  }
}

let configured = false;

export function configureMonaco(): void {
  if (configured) return;
  configured = true;
  const { ScriptTarget, javascriptDefaults, typescriptDefaults } = monaco.typescript;
  for (const defaults of [javascriptDefaults, typescriptDefaults]) {
    defaults.setCompilerOptions({
      target: ScriptTarget.ES2020,
      lib: ["es2020"],
      allowNonTsExtensions: true,
      noLib: false,
      strict: false,
      allowJs: true,
      checkJs: false,
    });
    defaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false });
    defaults.addExtraLib(ctxDeclarations, "file:///ctx.d.ts");
    defaults.addExtraLib(RUN_INPUTS, "file:///run-inputs.d.ts");
  }
  registerToolProviders();
}
