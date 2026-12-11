// Assembles the ctx object for one run (docs/worker-protocol.md §1; surface:
// docs/ctx-api.md, pinned v1). The type-only import of editor/ctx.d.ts keeps
// the completion surface the editor shows and the implementation surface the
// worker enforces checked against one declaration file.

import type { Ctx, MapApi, MapImage, PluginApi } from "../../editor/ctx.d.ts";
import type { BBox, FromWorker, RunId, StacItem } from "../protocol.ts";
import { createAiApi, type AiAnswer } from "./ai.ts";
import { CtxError } from "./errors.ts";
import { createRunApi, V1_TOOLS } from "./kernel.ts";
import { createLogApi } from "./log.ts";
import { createPluginApi } from "./plugin-api.ts";
import { cogLayerPayload, pngLayerPayload } from "./map.ts";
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
  /** Registers the resolver the bus calls when the main thread acks a layer
   *  (`layerAdded`, worker-protocol §2). */
  registerLayerAck: (layerRequestId: string, resolve: (layerId: string) => void) => void;
  /** Registers the resolver the bus calls when main answers an `ai:complete`
   *  (`ai:response` / `ai:refused`, worker-protocol §2). */
  registerAiWaiter: (requestId: string, resolve: (answer: AiAnswer) => void) => void;
  /** Plugins uploaded this session, by name (worker-protocol §2 `plugin`). */
  plugins?: ReadonlyMap<string, ArrayBuffer>;
  /** The pasted openEO token, when the page has one (ADR-0010). Read-only from
   *  the script's side: `ctx.openeo.connect()` uses it, nothing returns it. */
  accessToken?: string | null;
  /** Optional thin backend (ADR-0011); the only route for CDSE range reads. */
  backendUrl?: string | null;
  /** Whether this run has already been answered by the model, for the `ai`
   *  flag the layer message carries (design/ai-tools.md §5). */
  aiUsed?: () => boolean;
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

export function assembleCtx(hooks: CtxRunHooks): Ctx {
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
  const map: MapApi = {
    async addLayer(
      name: string,
      image: MapImage | ArrayBuffer,
      opts?: {
        bbox?: BBox;
        palette?: "ndvi" | "gray";
        min?: number;
        max?: number;
        opacity?: number;
        item?: StacItem;
      },
    ) {
      checkCancel();
      const request = (payload: ReturnType<typeof pngLayerPayload>, bbox: BBox) => {
        const layerRequestId = crypto.randomUUID();
        const ack = new Promise<string>((resolve) =>
          hooks.registerLayerAck(layerRequestId, resolve),
        );
        hooks.post({
          type: "layer",
          runId: hooks.runId,
          layerRequestId,
          payload,
          // ADR-0005: a plugin/tool item passed by the script keeps its own
          // provenance (processed_by "plugin", its local:// assets).
          item: opts?.item ?? localLayerItem(name, bbox),
          name,
          ...(hooks.aiUsed?.() === true ? { ai: true as const } : {}),
        });
        return ack;
      };

      if (image instanceof ArrayBuffer) {
        // COG bytes: deck.gl draws them on the GPU from the file's own
        // georeferencing (worker-protocol §2). `opts.bbox` only lands in the
        // provenance item; nothing downstream places the layer by it.
        const layerId = await request(cogLayerPayload(image), opts?.bbox ?? [0, 0, 0, 0]);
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
  };
  const plugin: PluginApi = createPluginApi({
    checkCancel,
    log,
    runId: hooks.runId,
    post: hooks.post,
    stdout: hooks.stdout,
    plugins: hooks.plugins ?? new Map(),
  });
  const ctx: Ctx = {
    run: createRunApi({ checkCancel, log, runId: hooks.runId }),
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
      backendUrl: hooks.backendUrl ?? null,
    }),
    map,
    openeo: createOpenEoApi({
      getToken: () => hooks.accessToken ?? null,
      checkCancel,
      log,
    }),
    ai: createAiApi({
      runId: hooks.runId,
      post: hooks.post,
      isCancelled: hooks.isCancelled,
      signal,
      registerAiWaiter: hooks.registerAiWaiter,
      toolIds: V1_TOOLS,
    }),
  };
  return ctx;
}
