// The two agent tools (docs/design/ai-integration.md §2; ADR-0017).
//
// A tool call puts a script in the same worker the Run button uses — there is
// no second runtime and no second API. The text of the API reference is the
// checked-in document, imported once, so a human and an agent read one file.
//
// Nothing here throws on purpose: a rejected tool surfaces to an agent as
// "Tool execution failed", which says nothing. A failure is `status: "error"`
// with the message.

import ctxApiText from "../../docs/ctx-api.md?raw";

export type RunStatus = "ok" | "error" | "cancelled";

/** What `run_script` answers with (design §2.1). */
export interface RunOutcome {
  runId: string;
  status: RunStatus;
  logs: string[];
  layerIds: string[];
  stacItems: number;
  elapsedMs: number;
  error?: string;
}

/** What the page gives the registration: the one worker, and nothing else. */
export interface AgentBridge {
  run(script: string, onLog: (line: string) => void, signal: AbortSignal): Promise<RunOutcome>;
  cancel(): void;
}

// Output caps (design §5): a runaway script must not become a 2 MB tool result.
export const MAX_LOGS = 40;
export const MAX_LAYER_IDS = 20;
export const MAX_SCRIPT_CHARS = 200_000;

export const CTX_SECTIONS = ["stac", "raster", "map", "run", "plugin", "openeo"] as const;
export type CtxSection = (typeof CTX_SECTIONS)[number];

/**
 * Slices `docs/ctx-api.md` at the `## ` heading that documents `ctx.<section>`,
 * up to the next heading. An unknown section returns the whole document: an
 * agent that guessed wrong should still get the reference.
 */
export function sliceCtxApi(section?: string): string {
  if (section === undefined) return ctxApiText;
  const needle = `\`ctx.${section}\``;
  const lines = ctxApiText.split("\n");
  const start = lines.findIndex((line) => line.startsWith("## ") && line.includes(needle));
  if (start < 0) return ctxApiText;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  const body = end < 0 ? rest : rest.slice(0, end);
  return [lines[start], "", ...body].join("\n").trim();
}

const RUN_SCRIPT_DESCRIPTION =
  "Run a JavaScript script against the browser's GIS runtime. `ctx` is the only global (see get_ctx_api). Returns logs, the STAC items produced, and the ids of layers added to the map. Typical script: `const items = await ctx.stac.search({...}); const r = await ctx.run('ndvi', {input: items[0]}); await ctx.map.addLayer(r, {name: 'NDVI'});`";

const GET_CTX_API_DESCRIPTION =
  "Return the reference for `ctx` (stac, raster, map, run, plugin, openeo). Pass `section` to get one part — `raster` covers window/load/open/readBand/stats/writeCOG.";

/** The failure shape both tools use — never a throw (design §3.3). */
function failed(message: string): RunOutcome {
  return {
    runId: "",
    status: "error",
    logs: [],
    layerIds: [],
    stacItems: 0,
    elapsedMs: 0,
    error: message,
  };
}

function capped(outcome: RunOutcome): RunOutcome {
  return {
    ...outcome,
    logs: outcome.logs.slice(-MAX_LOGS),
    layerIds: outcome.layerIds.slice(0, MAX_LAYER_IDS),
  };
}

/** Builds the two tool definitions over one bridge. No React, no DOM. */
export function createAgentTools(bridge: AgentBridge): WebMCP.ModelContextTool[] {
  return [
    {
      name: "run_script",
      title: "Run a GIS script",
      description: RUN_SCRIPT_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1, maxLength: MAX_SCRIPT_CHARS },
          filename: { type: "string", maxLength: 120 },
        },
        required: ["script"],
      },
      annotations: { readOnlyHint: false, untrustedContentHint: true },
      async execute(input: unknown, options: WebMCP.ToolExecuteCallbackOptions) {
        const { script } = (input ?? {}) as { script?: unknown };
        if (typeof script !== "string" || script.trim() === "") {
          return failed("run_script needs a non-empty `script` string");
        }
        if (script.length > MAX_SCRIPT_CHARS) {
          return failed(`script is ${script.length} characters; the limit is ${MAX_SCRIPT_CHARS}`);
        }
        if (options.signal.aborted) {
          return capped({ ...failed(""), status: "cancelled" });
        }
        try {
          return capped(await bridge.run(script, () => {}, options.signal));
        } catch (error) {
          return failed(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "get_ctx_api",
      title: "Read the ctx API reference",
      description: GET_CTX_API_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: { section: { enum: [...CTX_SECTIONS] } },
      },
      annotations: { readOnlyHint: true },
      execute(input: unknown) {
        const { section } = (input ?? {}) as { section?: unknown };
        if (section !== undefined && typeof section !== "string") {
          return { text: sliceCtxApi() };
        }
        return { text: sliceCtxApi(section) };
      },
    },
  ];
}
