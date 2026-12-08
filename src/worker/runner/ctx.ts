// Assembles the ctx object for one run (docs/worker-protocol.md §1; surface:
// docs/ctx-api.md, pinned v1). The type-only import of editor/ctx.d.ts keeps
// the completion surface the editor shows and the implementation surface the
// worker enforces checked against one declaration file.

import type { Ctx } from "../../editor/ctx.d.ts";
import type { FromWorker, RunId } from "../protocol.ts";
import { CtxError } from "./errors.ts";
import { createLogApi } from "./log.ts";
import { createRasterApi } from "./raster.ts";
import { createStacApi } from "./stac.ts";

/** ctx.capabilities.memoryBudget default (docs/ctx-api.md §9). */
export const DEFAULT_MEMORY_BUDGET = 512 * 1024 * 1024;

export interface CtxRunHooks {
  runId: RunId;
  post: (msg: FromWorker) => void;
  isCancelled: () => boolean;
  /** Merged tool/stdout lines for the console pane (slice 1: empty). */
  stdout: string[];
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
  const ctx: Ctx = {
    v: 1,
    capabilities: { memoryBudget: DEFAULT_MEMORY_BUDGET, stac: "earth-search-v1", raster: ["cog"] },
    signal,
    checkCancel,
    log,
    stac: createStacApi({ checkCancel, log, signal }),
    raster: createRasterApi({ checkCancel, log, signal, memoryBudget: DEFAULT_MEMORY_BUDGET }),
  };
  return ctx;
}
