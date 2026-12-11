// The kernel allowlist, in one place with no wasm import (docs/ctx-api.md §5).
// The worker validates `ctx.run` ids against it; the page validates a model's
// envelope against the same list, so a plan can never name a tool this build
// does not ship.

import type { V1ToolId } from "../../editor/ctx.d.ts";

/** Ids are checked against the shipped binary by tests/kernel.test.ts
 *  (manifests), never assumed. */
export const V1_TOOLS = [
  "raster_calculator",
  "reproject_raster",
  "extract_cog_subset",
  "clip_raster_to_polygon",
  "raster_summary_stats",
] as const satisfies readonly V1ToolId[];

export function isV1Tool(id: string): id is V1ToolId {
  return (V1_TOOLS as readonly string[]).includes(id);
}
