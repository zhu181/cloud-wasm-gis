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
}
