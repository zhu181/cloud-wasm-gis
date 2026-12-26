// ctx.run — the kernel surface (docs/ctx-api.md §5, ADR-0020).
//
// The kernel is geolibre-wasm: a wasm-bindgen library (6.5 MiB) plus a WASI CLI
// (22.8 MiB) that hosts 1066 tools behind a CLI-style argv. #12 curated five of
// them for v1; #76 opened the whole surface through a thin adapter whose
// contract is the tool manifest (src/worker/runner/tool-adapter.ts): strict
// params, per-run caps, and provenance on every produced item.
//
// Loading is lazy and one-shot per worker: neither wasm is fetched until a
// script actually calls ctx.run, so the M1 page weight and the 2 s budget are
// untouched. The bytes come from public/vendor/ rather than a `?url` import:
// geolibre-wasm's `exports` map does not list its wasm files, so Vite refuses
// to resolve them as assets (scripts/vendor-wasm.mjs does the copying).

import type { CogBytes, ToolResult, V1ToolId } from "../../editor/ctx.d.ts";
import type { StacItem } from "../protocol.ts";
import { GEOLIBRE_WASM, GEOLIBRE_WASM_VERSION } from "../../generated/geolibre-wasm.ts";
import type { BudgetLedger } from "./budget.ts";
import { CtxError, toCtxError } from "./errors.ts";
import type { LogApi } from "../../editor/ctx.d.ts";
import {
  type RunCaps,
  MANIFEST_VERSION,
  capStdout,
  enforceCaps,
  hasFlag,
  isFileProducing,
  outputExtensionFor,
  outputParam,
  translateParams,
} from "./tool-adapter.ts";

/** The five curated ids #12 pinned, in the order d.ts / docs list them: sugar
 *  over the same adapter, with summaries answered without booting 23 MiB of
 *  wasm. Ids are checked against the shipped binary by tests/kernel.test.ts. */
export const V1_TOOLS = [
  "raster_calculator",
  "reproject_raster",
  "extract_cog_subset",
  "clip_raster_to_polygon",
  "raster_summary_stats",
] as const satisfies readonly V1ToolId[];

/** Static summaries for `listTools()` — the allowlist is a product decision, so
 *  it is answered without booting 23 MiB of wasm. tests/kernel.test.ts asserts
 *  these are the kernel's own manifest summaries, verbatim. */
export const V1_TOOL_SUMMARIES: Record<V1ToolId, string> = {
  raster_calculator: "Evaluates a mathematical expression on a list of input rasters cell-by-cell.",
  reproject_raster: "Reproject (warp) a raster into a target EPSG coordinate reference system.",
  extract_cog_subset: "Extract a bbox subset from a local or HTTP Cloud Optimized GeoTIFF.",
  clip_raster_to_polygon:
    "Clips a raster to polygon extents; outside polygon cells are set to NoData.",
  raster_summary_stats: "Computes basic summary statistics for valid raster cells.",
};

export interface KernelRuntime {
  checkCancel: () => void;
  log: LogApi;
  /** Identifies the run in synthesized item ids (`local://<runId>/<file>`). */
  runId: string;
  /** Per-run artifact/byte counters (#76 caps), shared by every call in a run. */
  caps?: RunCaps;
  /** FNV-1a hex of the script that called the tool (#76 provenance). */
  scriptHash?: string;
  /** Ids of the items whose bytes this run read: the produced item's parents. */
  parentItems?: Set<string>;
  /** The run's total-memory ledger (#70). Harvested output is retained by the
   *  script until the run ends, so it counts — `enforceCaps`' 256 MiB per-run
   *  cap bounds one tool's output, this bounds everything at once. */
  budget?: BudgetLedger | undefined;
}

export interface Kernel {
  runTool: (
    tool: string,
    opts: { args?: string[]; input?: Record<string, Uint8Array | ArrayBuffer | string> },
  ) => Promise<{ exitCode: number; stdout: string[]; files: Record<string, Uint8Array> }>;
  listManifests: () => Promise<{ id: string; summary?: string }[]>;
}

let kernelPromise: Promise<Kernel> | null = null;
let libPromise: Promise<typeof import("geolibre-wasm")> | null = null;

/** Fetches one vendored wasm binary, with the 404 message a developer needs. */
async function fetchWasm(path: string, rt: { log: LogApi }): Promise<Uint8Array<ArrayBuffer>> {
  const url = import.meta.env.BASE_URL + path;
  let response: Response;
  try {
    response = await fetch(url);
  } catch (e) {
    throw toCtxError(e, "NETWORK");
  }
  if (!response.ok) {
    throw new CtxError(`kernel asset missing: ${url} → HTTP ${response.status}`, {
      code: "NETWORK",
      hint: "run `npm run vendor:wasm` (predev/prebuild/pretest do it for you)",
    });
  }
  const bytes = new Uint8Array(await response.arrayBuffer()); // copies out of the stream
  rt.log.debug(`kernel asset ${path}`, { bytes: bytes.byteLength });
  return bytes;
}

/** The lib wasm alone (6.8 MB). Georeferencing reads need it; the CLI does
 *  not, so a plugin-only run never pays for the 24 MB kernel. */
export function ensureLib(rt: {
  checkCancel: () => void;
  log: LogApi;
}): Promise<typeof import("geolibre-wasm")> {
  libPromise ??= (async () => {
    const [lib, libBytes] = await Promise.all([
      import("geolibre-wasm"),
      fetchWasm(GEOLIBRE_WASM.lib, rt),
    ]);
    await lib.default({ module_or_path: libBytes });
    return lib;
  })().catch((e: unknown) => {
    libPromise = null; // a failed load must not poison later runs
    throw toCtxError(e, "TOOL_FAILED");
  });
  return libPromise;
}

/** Loads (once) and returns the kernel. Errors are normalised: both wasm
 *  packages reject with bare strings when something goes wrong. */
export function loadKernel(rt: KernelRuntime): Promise<Kernel> {
  kernelPromise ??= (async (): Promise<Kernel> => {
    rt.log.info("loading the analysis kernel (~10 MB gz, once per worker)", {
      version: GEOLIBRE_WASM_VERSION,
    });
    try {
      const [, tools, cliBytes] = await Promise.all([
        ensureLib(rt),
        import("geolibre-wasm/tools"),
        fetchWasm(GEOLIBRE_WASM.cli, rt),
      ]);
      rt.checkCancel();
      await tools.initTools(cliBytes);
      rt.log.info("analysis kernel ready");
      return {
        runTool: tools.runTool as unknown as Kernel["runTool"],
        listManifests: tools.listManifests as unknown as Kernel["listManifests"],
      };
    } catch (e) {
      kernelPromise = null; // a failed load must not poison later runs
      throw toCtxError(e, "TOOL_FAILED");
    }
  })();
  return kernelPromise;
}

/** Test seam: drop the cached module (the worker itself never needs this). */
export function resetKernelForTests(): void {
  kernelPromise = null;
  libPromise = null;
}

/** `--flag=value` from a plain object, skipping undefined. */
function flags(values: Record<string, string | number | boolean | undefined>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    out.push(`--${key}=${String(value)}`);
  }
  return out;
}

/** The ADR-0005 item for any run's produced files (tools and plugins alike).
 *  Provenance (#76): the tool id, the catalogue (manifest) version, the
 *  script's hash and the ids of the items the run read. */
export function filesToItem(options: {
  id: string;
  tool: string;
  files: Record<string, ArrayBuffer>;
  runId: string;
  bbox: [number, number, number, number] | null;
  processedBy: "local" | "plugin";
  scriptHash?: string;
  parentItems?: string[];
}): StacItem {
  const { id: itemId, tool, files, runId, bbox, processedBy, scriptHash, parentItems } = options;
  const assets: StacItem["assets"] = {};
  for (const [path, buffer] of Object.entries(files)) {
    assets[path] = {
      // Bytes live in `files`; the href is provenance, not a fetchable address.
      href: `local://${runId}/${path}`,
      type:
        path.endsWith(".geojson") || path.endsWith(".json") ? "application/geo+json" : "image/tiff",
      roles: ["data"],
      ...(buffer.byteLength !== undefined ? {} : {}),
    };
  }
  return {
    type: "Feature",
    id: itemId,
    collection: "local",
    bbox: bbox ?? [0, 0, 0, 0],
    geometry: null,
    properties: {
      datetime: new Date().toISOString(),
      processed_by: processedBy,
      tool,
      files: Object.keys(files),
      manifest_version: MANIFEST_VERSION,
      ...(scriptHash !== undefined ? { script_hash: scriptHash } : {}),
      ...(parentItems !== undefined && parentItems.length > 0 ? { parent_items: parentItems } : {}),
    },
    assets,
  };
}

/** Injection seam for tests: the real loader fetches 23 MiB of wasm. */
export type KernelLoader = (rt: KernelRuntime) => Promise<Kernel>;

export interface RunApiImpl {
  listTools(): Promise<{ id: V1ToolId; summary: string }[]>;
  /** The full catalogue (#76): manifest params in, argv plus /work files out. */
  tool(id: string, params?: Record<string, unknown>): Promise<ToolResult>;
  rasterCalculator(q: {
    expression: string;
    inputs: Record<string, ArrayBuffer>;
    output?: string;
    epsg?: number;
    transform?: Float64Array;
    nodata?: number;
  }): Promise<CogBytes>;
}

export function createRunApi(rt: KernelRuntime, deps: { load?: KernelLoader } = {}): RunApiImpl {
  const load = deps.load ?? loadKernel;
  const caps: RunCaps = rt.caps ?? { artifacts: 0, bytes: 0 };
  rt.caps = caps;

  /** One kernel invocation: argv in, harvested files out, §10.7 enforced.
   *  Shared by the adapter and the curated sugar, so caps and provenance
   *  cannot drift between the two entry points. */
  const invoke = async (
    id: string,
    args: string[],
    input: Record<string, Uint8Array>,
  ): Promise<ToolResult> => {
    rt.checkCancel();
    const kernel = await load(rt);
    rt.log.info(`running ${id}`, { args });
    let raw: Awaited<ReturnType<Kernel["runTool"]>>;
    try {
      raw = await kernel.runTool(id, { args, input });
    } catch (e) {
      // A guest trap arrives as Error("<tool> crashed: …") from tools.mjs.
      throw toCtxError(e, "TOOL_FAILED");
    }
    rt.checkCancel();

    const files: Record<string, ArrayBuffer> = {};
    for (const [path, bytes] of Object.entries(raw.files ?? {})) {
      const copy = new Uint8Array(bytes);
      files[path] = copy.buffer;
    }
    if (raw.exitCode !== 0) {
      throw new CtxError(`${id} exited with code ${raw.exitCode}`, {
        code: "TOOL_FAILED",
        hint: raw.stdout.at(-1) ?? "see the console for the tool's output",
        cause: raw.stdout.join("\n"),
      });
    }
    enforceCaps(caps, files); // #76: 50 files / 256 MiB per run
    // #70: what a tool hands back is retained until the run ends, so the total
    // ledger counts it too — reserved after the per-run cap, so a tool that is
    // fine on its own can still be refused when the run is already full.
    if (rt.budget !== undefined) {
      let bytes = 0;
      for (const buffer of Object.values(files)) bytes += buffer.byteLength;
      if (bytes > 0) rt.budget.reserve(`output of ${id}`, bytes);
    }
    const bbox = await boundsOfFirstCog(files, rt);
    return {
      exitCode: raw.exitCode,
      stdout: capStdout(raw.stdout), // #76: 64 KiB, with a truncation line
      files,
      item: filesToItem({
        id: `tool-${id}-${rt.runId}`,
        tool: id,
        files,
        runId: rt.runId,
        bbox,
        processedBy: "local",
        ...(rt.scriptHash !== undefined ? { scriptHash: rt.scriptHash } : {}),
        ...(rt.parentItems !== undefined ? { parentItems: [...rt.parentItems] } : {}),
      }),
    };
  };

  /** §10.7: a file-producing tool that harvested nothing is an error, not a
   *  success — the trap #76 exists to close. */
  const assertProduced = (id: string, result: ToolResult, injected: string | undefined): void => {
    if (Object.keys(result.files).length > 0) return;
    throw new CtxError(`${id} produced no output file`, {
      code: "EMPTY_RESULT",
      hint: `pass an explicit output (the runner injected ${injected ?? "none"})`,
      cause: result.stdout.join("\n"),
    });
  };

  return {
    async listTools() {
      await load(rt); // the curated set is static; the boot is the proof it exists
      return V1_TOOLS.map((id) => ({ id, summary: V1_TOOL_SUMMARIES[id] }));
    },

    async tool(id, params) {
      // Async on purpose: a rejected promise, never a synchronous throw, so a
      // script's try/catch and the runner's normalisation both see it. The
      // manifest check happens before the 23 MiB boot, so a typo costs nothing.
      const { args, input, entry } = translateParams(id, params);
      const producing = isFileProducing(entry);
      if (producing) {
        const output = outputParam(entry);
        if (output !== undefined && !hasFlag(args, output)) {
          args.push(`--${output}=/work/${id}${outputExtensionFor(entry)}`);
        }
      }
      const result = await invoke(id, args, input);
      if (producing)
        assertProduced(
          id,
          result,
          args.find((a) => a.startsWith("--output")),
        );
      return result;
    },

    async rasterCalculator(q): Promise<CogBytes> {
      if (Object.keys(q.inputs).length === 0) {
        throw new CtxError("rasterCalculator needs at least one input", {
          code: "INVALID_INPUT",
          hint: "inputs: { nir: nirCogBytes, red: redCogBytes } — keys become the expression variables",
        });
      }
      if (q.epsg !== undefined || q.transform !== undefined || q.nodata !== undefined) {
        rt.log.warn(
          "rasterCalculator: epsg/transform/nodata are ignored — georeferencing comes from the input COGs",
        );
      }
      const output = q.output ?? "calculator.tif";
      const names = Object.keys(q.inputs);
      const input: Record<string, Uint8Array> = {};
      for (const name of names) input[`${name}.tif`] = new Uint8Array(q.inputs[name]!);
      const result = await invoke(
        "raster_calculator",
        flags({
          expression: q.expression,
          inputs: names.map((name) => `/work/${name}.tif`).join(","),
          output: `/work/${output}`,
        }),
        input,
      );
      const data = result.files[output] ?? Object.values(result.files)[0];
      if (data === undefined) {
        throw new CtxError("rasterCalculator produced no raster", {
          code: "EMPTY_RESULT",
          hint: `expected /work/${output}; stdout: ${result.stdout.at(-1) ?? "(empty)"}`,
        });
      }
      return { data, item: result.item, bytes: data.byteLength };
    },
  };
}

/** Best-effort WGS84 envelope for the item, read from the first output raster.
 *  The kernel's reader is synchronous and throws bare strings, so failures
 *  leave the item without a bbox rather than failing the run. */
export async function boundsOfFirstCog(
  files: Record<string, ArrayBuffer>,
  rt: KernelRuntime,
): Promise<[number, number, number, number] | null> {
  const first = Object.values(files).find((buffer) => buffer.byteLength > 0);
  if (first === undefined) return null;
  try {
    const { GeoTiffReader } = await ensureLib(rt);
    const reader = new GeoTiffReader(new Uint8Array(first));
    try {
      const bounds = reader.bounds_lonlat();
      if (bounds.length < 4) return null;
      return [bounds[0]!, bounds[1]!, bounds[2]!, bounds[3]!];
    } finally {
      reader.free();
    }
  } catch {
    return null;
  }
}
