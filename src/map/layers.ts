// The map pane (docs/worker-protocol.md §1 layout: src/map/**). MapLibre is
// the base; layers arriving from the worker are mounted here and the registry
// is the app's source of truth for what is on the map (worker-protocol §3:
// the layer registry lives main-side).

import type { BBox } from "../worker/protocol.ts";

export type LayerProvenance = "stac" | "local" | "plugin" | "openeo";

export interface MapLayer {
  /** Worker-side layer request id — the `layerAdded` ack key. */
  requestId: string;
  /** Main-thread layer id (what the worker's addLayer resolves with). */
  id: string;
  name: string;
  provenance: LayerProvenance;
  /** png layers: object URL + where the pixels go. */
  url: string;
  bbox: BBox;
  opacity: number;
  runId: string;
}

export function layerProvenance(item: { properties: { processed_by?: unknown } }): LayerProvenance {
  const value = item.properties.processed_by;
  return value === "stac" || value === "plugin" || value === "openeo" ? value : "local";
}
