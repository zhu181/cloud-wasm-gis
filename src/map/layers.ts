// The map pane (docs/worker-protocol.md §1 layout: src/map/**). MapLibre is
// the base; layers arriving from the worker are mounted here and the registry
// is the app's source of truth for what is on the map (worker-protocol §3:
// the layer registry lives main-side).

import type { BBox } from "../worker/protocol.ts";

export type LayerProvenance = "stac" | "local" | "plugin" | "openeo";

interface MapLayerBase {
  /** Worker-side layer request id — the `layerAdded` ack key. */
  requestId: string;
  /** Main-thread layer id (what the worker's addLayer resolves with). */
  id: string;
  name: string;
  provenance: LayerProvenance;
  /** The run that drew it had a model-written plan (design/ai-tools.md §5).
   *  Kept apart from `provenance`: where the pixels came from is a different
   *  question from who wrote the script that made them. */
  aiPlanned?: true;
  opacity: number;
  runId: string;
}

/** A worker-rendered PNG, placed by its bbox (MapLibre image source). */
export interface PngLayer extends MapLayerBase {
  kind: "png";
  url: string;
  bbox: BBox;
}

/** A COG the script produced or read, drawn by deck.gl on the GPU. It carries
 *  its own georeferencing, so there is no bbox: the layer reprojects from the
 *  file (that is why COG bytes go straight to `COGLayer`, worker-protocol §2). */
export interface CogLayer extends MapLayerBase {
  kind: "cog";
  bytes: ArrayBuffer;
}

export type MapLayer = PngLayer | CogLayer;

export function layerProvenance(item: { properties: { processed_by?: unknown } }): LayerProvenance {
  const value = item.properties.processed_by;
  return value === "stac" || value === "plugin" || value === "openeo" ? value : "local";
}
