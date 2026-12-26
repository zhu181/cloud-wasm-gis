// The three agent tools (docs/design/ai-integration.md §2; ADR-0017).
//
// A tool call puts a script in the same worker the Run button uses — there is
// no second runtime and no second API. The text of the API reference is the
// checked-in document, imported once, so a human and an agent read one file.
//
// Nothing here throws on purpose: a rejected tool surfaces to an agent as
// "Tool execution failed", which says nothing. A failure is `status: "error"`
// with the message.

import ctxApiText from "../../docs/ctx-api.md?raw";
import { catalogueSection } from "./catalogue.ts";
import {
  ARTIFACT_KINDS,
  formatBytes,
  toBase64,
  type Artifact,
  type ArtifactDescriptor,
  type ArtifactKind,
  type ArtifactQuery,
} from "../map/artifacts.ts";

export type RunStatus = "ok" | "error" | "cancelled";

/** What `run_script` answers with (design §2.1). */
export interface RunOutcome {
  runId: string;
  status: RunStatus;
  logs: string[];
  layerIds: string[];
  stacItems: number;
  elapsedMs: number;
  /** What this Run left behind (issue #36): descriptors only, never bytes. */
  artifacts: ArtifactDescriptor[];
  error?: string;
}

/** What the page gives the registration: the one worker, and nothing else. */
export interface AgentBridge {
  run(script: string, onLog: (line: string) => void, signal: AbortSignal): Promise<RunOutcome>;
  cancel(): void;
  /** `runId` omitted means the most recent Run with artifacts (ADR-0019 §5). */
  getArtifact(query: ArtifactQuery): Artifact | undefined;
}

// Output caps (design §5): a runaway script must not become a 2 MB tool result.
export const MAX_LOGS = 40;
export const MAX_LAYER_IDS = 20;
export const MAX_SCRIPT_CHARS = 200_000;
/** Above this, a tool result would be a payload, not an answer: use the page. */
export const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;

export const CTX_SECTIONS = ["stac", "raster", "map", "run", "plugin", "openeo", "tools"] as const;
export type CtxSection = (typeof CTX_SECTIONS)[number];

/**
 * Slices `docs/ctx-api.md` at the `## ` heading that documents `ctx.<section>`,
 * up to the next heading. An unknown section returns the whole document: an
 * agent that guessed wrong should still get the reference.
 */
export function sliceCtxApi(section?: string, query?: string, category?: string): string {
  // `tools` is not prose in docs/ctx-api.md: it is the generated catalogue
  // (#77), so it is answered from the artifact rather than the document.
  if (section === "tools") return catalogueSection(query, category);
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
  "Run a JavaScript script against the browser's GIS runtime. `ctx` is the only global (see get_ctx_api). Returns logs, the STAC items produced, the ids of layers added to the map, and descriptors of downloadable artifacts. Typical script: `const items = await ctx.stac.search({...}); const r = await ctx.run('ndvi', {input: items[0]}); await ctx.map.addLayer(r, {name: 'NDVI'});`";

const GET_CTX_API_DESCRIPTION =
  'Return the reference for `ctx` (stac, raster, map, run, plugin, openeo, tools). Pass `section` to get one part — `raster` covers window/load/open/readBand/stats/writeCOG. `section: "tools"` lists the 1066-tool catalogue; add `query` and `category` to get a tool\'s params instead of the whole id list.';

const GET_ARTIFACT_DESCRIPTION =
  "Return one artifact's bytes as base64, by `name` from a run_script result. A layer's raster and its provenance Item can share a `name`; pass `kind` to pick one. Omit `runId` for the most recent Run that registered at least one artifact. Results are capped at 4 MiB; larger artifacts must be downloaded from the page.";

/** The failure shape the run tools use — never a throw (design §3.3). */
function failed(message: string): RunOutcome {
  return {
    runId: "",
    status: "error",
    logs: [],
    layerIds: [],
    stacItems: 0,
    elapsedMs: 0,
    artifacts: [],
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

/** A tool failure is `status: "error"` — the same shape run_script returns. */
function toolError(message: string): { status: "error"; error: string } {
  return { status: "error", error: message };
}

export interface AgentToolOptions {
  /** Test seam for the 4 MiB cap; production always uses MAX_ARTIFACT_BYTES. */
  maxArtifactBytes?: number;
}

/** Builds the three tool definitions over one bridge. No React, no DOM. */
export function createAgentTools(
  bridge: AgentBridge,
  options: AgentToolOptions = {},
): WebMCP.ModelContextTool[] {
  const maxArtifactBytes = options.maxArtifactBytes ?? MAX_ARTIFACT_BYTES;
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
        properties: {
          section: { enum: [...CTX_SECTIONS] },
          query: {
            type: "string",
            description: "section=tools only: filter by id, summary or category",
          },
          category: {
            type: "string",
            description:
              "section=tools only: restrict to one catalogue category (Raster, Vector, …)",
          },
        },
      },
      annotations: { readOnlyHint: true },
      execute(input: unknown) {
        const { section, query, category } = (input ?? {}) as {
          section?: unknown;
          query?: unknown;
          category?: unknown;
        };
        if (section !== undefined && typeof section !== "string") {
          return { text: sliceCtxApi() };
        }
        return {
          text: sliceCtxApi(
            section,
            typeof query === "string" ? query : undefined,
            typeof category === "string" ? category : undefined,
          ),
        };
      },
    },
    {
      name: "get_artifact",
      title: "Read an artifact",
      description: GET_ARTIFACT_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          runId: { type: "string" },
          name: { type: "string", minLength: 1 },
          kind: { enum: [...ARTIFACT_KINDS] },
        },
        required: ["name"],
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute(input: unknown) {
        const { runId, name, kind } = (input ?? {}) as {
          runId?: unknown;
          name?: unknown;
          kind?: unknown;
        };
        if (typeof name !== "string" || name.trim() === "") {
          return toolError("get_artifact needs a non-empty `name` string");
        }
        if (runId !== undefined && typeof runId !== "string") {
          return toolError("get_artifact's `runId` must be a string when provided");
        }
        if (
          kind !== undefined &&
          (typeof kind !== "string" || !(ARTIFACT_KINDS as readonly string[]).includes(kind))
        ) {
          return toolError("get_artifact's `kind` must be png, cog, stac-item or stac-items");
        }
        const artifact = bridge.getArtifact({
          runId,
          name,
          ...(kind === undefined ? {} : { kind: kind as ArtifactKind }),
        });
        if (artifact === undefined) {
          const where = runId === undefined ? "the most recent run with artifacts" : `run ${runId}`;
          return toolError(`no artifact named "${name}" in ${where}`);
        }
        if (artifact.data.byteLength > maxArtifactBytes) {
          return toolError(
            `artifact "${artifact.name}" is ${artifact.data.byteLength} bytes (${formatBytes(artifact.data.byteLength)}); get_artifact returns at most ${formatBytes(maxArtifactBytes)}. Use the page download instead.`,
          );
        }
        return {
          name: artifact.name,
          mime: artifact.mime,
          bytes: artifact.data.byteLength,
          base64: toBase64(artifact.data),
        };
      },
    },
  ];
}
