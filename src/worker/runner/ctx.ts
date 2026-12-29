// Assembles the ctx object for one run (docs/worker-protocol.md §1; surface:
// docs/ctx-api.md, pinned v1). The type-only import of editor/ctx.d.ts keeps
// the completion surface the editor shows and the implementation surface the
// worker enforces checked against one declaration file.

import type { Ctx, MapApi, MapImage, PluginApi } from "../../editor/ctx.d.ts";
import type { BBox, CogStretch, FromWorker, LayerPayload, RunId, StacItem } from "../protocol.ts";
import { CtxError } from "./errors.ts";
import { createBudgetLedger, type BudgetLedger } from "./budget.ts";
import { createRunApi } from "./kernel.ts";
import { scriptHash } from "./tool-adapter.ts";
import { createLogApi } from "./log.ts";
import { createPluginApi } from "./plugin-api.ts";
import { cogLayerPayload, payloadBytes, pngLayerPayload } from "./map.ts";
import { createOpenEoApi } from "./openeo.ts";
import { createRasterApi } from "./raster.ts";
import { createStacApi } from "./stac.ts";

/** ctx.capabilities.memoryBudget default (docs/ctx-api.md §9). */
export const DEFAULT_MEMORY_BUDGET = 512 * 1024 * 1024;

export interface CtxRunHooks {
  runId: RunId;
  post: (msg: FromWorker) => void;
  isCancelled: () => boolean;
  /** Merged tool/stdout lines for the console pane. */
  stdout: string[];
  /** Registers the settle pair the bus calls when the main thread acks a layer
   *  (`layerAdded`, worker-protocol §2) — and rejects with CANCELED when the
   *  run ends without an ack. */
  registerLayerAck: (
    layerRequestId: string,
    resolve: (layerId: string) => void,
    reject: (reason: unknown) => void,
  ) => void;
  /** Registers the settle pair the bus calls once the map has moved (`fitDone`,
   *  worker-protocol §2); rejected with CANCELED when the run ends first. */
  registerFitAck: (
    fitRequestId: string,
    resolve: () => void,
    reject: (reason: unknown) => void,
  ) => void;
  /** Plugins uploaded this session, by name (worker-protocol §2 `plugin`). */
  plugins?: ReadonlyMap<string, ArrayBuffer>;
  /** The pasted openEO token, when the page has one (ADR-0010). Read-only from
   *  the script's side: `ctx.openeo.connect()` uses it, nothing returns it. */
  accessToken?: string | null;
  /** Optional thin backend (ADR-0011); the only route for CDSE range reads. */
  backendUrl?: string | null;
  /** The script text of this run, hashed for provenance (#76). */
  code?: string;
}

/** One run's ctx plus its teardown. `dispose()` releases what the script left
 *  behind (live raster handles, §9) and must run in a `finally`: a cancelled
 *  or thrown run leaks wasm memory otherwise. */
export interface CtxAssembly {
  ctx: Ctx;
  /** The run's total-memory ledger (#70); the worker reports its peak at run end. */
  budget: BudgetLedger;
  dispose(): void;
}

/** Provenance item for a locally rendered layer (ADR-0005: every layer carries
 *  the item it came from; locally computed images get a synthetic local item). */
function localLayerItem(name: string, bbox: BBox): StacItem {
  return {
    type: "Feature",
    id: `layer-${name}`,
    collection: "local",
    bbox,
    geometry: null,
    properties: { datetime: new Date().toISOString(), processed_by: "local", layer: name },
    assets: {},
  };
}

export function assembleCtx(hooks: CtxRunHooks): CtxAssembly {
  const cleanups: (() => void)[] = [];
  const abort = new AbortController();
  const checkCancel = (): void => {
    if (!hooks.isCancelled()) return;
    if (!abort.signal.aborted) abort.abort(); // ctx.signal follows the cancel
    throw new CtxError("the run was cancelled", {
      code: "CANCELED",
      hint: "committed layers stay on the map (ctx-api §7)",
    });
  };
  const signal = abort.signal;
  const log = createLogApi({ runId: hooks.runId, post: hooks.post });
  // #70: one ledger per run, counting every byte the worker retains — handles,
  // COG bytes, tool output and the layer payloads handed to the page. Soft
  // line 1 GiB (warn once, keep going), hard line 1.5 GiB (refuse before
  // allocating), both from the resolution.
  const budget: BudgetLedger = createBudgetLedger({
    onSoftWarn: (report) => {
      const biggest = report.entries[0];
      log.warn(
        `memory: ${(report.total / 2 ** 30).toFixed(2)} GiB retained — past the ${(report.softLimit / 2 ** 30).toFixed(1)} GiB soft line` +
          (biggest === undefined
            ? ""
            : `; ${biggest.label} holds ${(biggest.bytes / 2 ** 30).toFixed(2)} GiB`),
        {
          kind: "memory",
          total: report.total,
          softLimit: report.softLimit,
          hardLimit: report.hardLimit,
          holders: report.entries.slice(0, 5),
        },
      );
    },
  });
  const map: MapApi = {
    async addLayer(
      name: string,
      image: MapImage | ArrayBuffer,
      opts?: {
        bbox?: BBox;
        palette?: "ndvi" | "gray";
        min?: number;
        max?: number;
        nodata?: number;
        opacity?: number;
        item?: StacItem;
      },
    ) {
      checkCancel();
      const request = (payload: LayerPayload, bbox: BBox) => {
        // #70: the payload is transferred, not freed — the page keeps it for as
        // long as the layer is on the map, so it counts against the run.
        budget.reserve(`layer "${name}"`, payloadBytes(payload));
        const layerRequestId = crypto.randomUUID();
        const ack = new Promise<string>((resolve, reject) =>
          hooks.registerLayerAck(layerRequestId, resolve, reject),
        );
        // The script may hand the promise off without awaiting it (fire and
        // forget is legal); a run-end rejection then must not surface as an
        // unhandled rejection, which would poison the whole page. The script's
        // own `await` still observes it.
        ack.catch(() => undefined);
        hooks.post({
          type: "layer",
          runId: hooks.runId,
          layerRequestId,
          payload,
          // ADR-0005: a plugin/tool item passed by the script keeps its own
          // provenance (processed_by "plugin", its local:// assets).
          item: opts?.item ?? localLayerItem(name, bbox),
          name,
        });
        return ack;
      };

      if (image instanceof ArrayBuffer) {
        // COG bytes: deck.gl draws them on the GPU from the file's own
        // georeferencing (worker-protocol §2). `opts.bbox` only lands in the
        // provenance item; nothing downstream places the layer by it.
        // A one-sided range (only min or only max) is no range: pass it
        // through and let the pipeline ignore it.
        const stretch: CogStretch | undefined =
          opts?.min !== undefined || opts?.max !== undefined || opts?.nodata !== undefined
            ? {
                ...(opts.min !== undefined ? { min: opts.min } : {}),
                ...(opts.max !== undefined ? { max: opts.max } : {}),
                ...(opts.nodata !== undefined ? { nodata: opts.nodata } : {}),
              }
            : undefined;
        const layerId = await request(cogLayerPayload(image, stretch), opts?.bbox ?? [0, 0, 0, 0]);
        checkCancel();
        log.info(`layer "${name}" added as ${layerId}`, { layerId });
        return layerId;
      }

      if (opts?.bbox === undefined) {
        throw new CtxError(`layer "${name}" needs a bbox: the PNG path places pixels by bbox`, {
          code: "INVALID_INPUT",
          hint: "pass { bbox: window.bbox } — only COG bytes carry their own georeferencing",
        });
      }
      const bbox = opts.bbox;
      if (image.width * image.height !== image.values.length) {
        throw new CtxError(
          `image ${image.width}x${image.height} needs ${image.width * image.height} values, got ${image.values.length}`,
          { code: "INVALID_INPUT", hint: "pass window.values together with window.width/height" },
        );
      }
      const payload = pngLayerPayload(image.values, image.width, image.height, bbox, {
        palette: opts.palette ?? "gray",
        ...(opts.min !== undefined ? { min: opts.min } : {}),
        ...(opts.max !== undefined ? { max: opts.max } : {}),
        ...(opts.opacity !== undefined ? { opacity: opts.opacity } : {}),
      });
      const layerId = await request(payload, bbox);
      checkCancel();
      log.info(`layer "${name}" added as ${layerId}`, { layerId });
      return layerId;
    },

    async fit(bbox: BBox, opts?: { padding?: number; maxZoom?: number }): Promise<void> {
      checkCancel();
      // MapLibre throws on a degenerate box, and that throw would happen on the
      // main thread where nothing can report it back — so the check is here,
      // where it can still reach the script.
      if (!bbox.every(Number.isFinite) || bbox[0] > bbox[2] || bbox[1] > bbox[3]) {
        throw new CtxError(`fit needs a [west, south, east, north] box, got ${bbox.join(", ")}`, {
          code: "INVALID_INPUT",
          hint: "pass window.bbox or the item's bbox (ctx-api §0)",
        });
      }
      // The viewport is main-thread state: the promise stays pending until the
      // camera has actually moved, so `await` orders the next statement after
      // the fit rather than after the postMessage (§3b).
      const fitRequestId = crypto.randomUUID();
      const ack = new Promise<void>((resolve, reject) =>
        hooks.registerFitAck(fitRequestId, resolve, reject),
      );
      ack.catch(() => undefined); // see the addLayer note: fire-and-forget is legal
      hooks.post({
        type: "fit",
        runId: hooks.runId,
        fitRequestId,
        bbox,
        ...(opts?.padding !== undefined ? { padding: opts.padding } : {}),
        ...(opts?.maxZoom !== undefined ? { maxZoom: opts.maxZoom } : {}),
      });
      await ack;
      checkCancel();
    },
  };
  const plugin: PluginApi = createPluginApi({
    checkCancel,
    log,
    runId: hooks.runId,
    post: hooks.post,
    stdout: hooks.stdout,
    plugins: hooks.plugins ?? new Map(),
  });
  // #76 provenance: item ids whose bytes this run read become the produced
  // item's parents, and the script's hash says which code produced them.
  const parentItems = new Set<string>();
  const runApi = createRunApi({
    checkCancel,
    log,
    runId: hooks.runId,
    parentItems,
    budget,
    ...(hooks.code !== undefined ? { scriptHash: scriptHash(hooks.code) } : {}),
  });
  const ctx: Ctx = {
    run: runApi,
    plugin,
    v: 1,
    capabilities: { memoryBudget: DEFAULT_MEMORY_BUDGET, stac: "earth-search-v1", raster: ["cog"] },
    signal,
    checkCancel,
    log,
    stac: createStacApi({ checkCancel, log, signal }),
    raster: createRasterApi({
      checkCancel,
      log,
      signal,
      memoryBudget: DEFAULT_MEMORY_BUDGET,
      budget,
      backendUrl: hooks.backendUrl ?? null,
      onCleanup: (release) => cleanups.push(release),
      onItemRead: (itemId) => parentItems.add(itemId),
    }),
    map,
    openeo: createOpenEoApi({
      getToken: () => hooks.accessToken ?? null,
      checkCancel,
      log,
    }),
  };
  return {
    ctx,
    budget,
    dispose() {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // A release failure must not mask the run's own result.
        }
      }
    },
  };
}
