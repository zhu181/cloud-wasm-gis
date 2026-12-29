// The map pane (docs/worker-protocol.md §1 layout: src/map/**). MapLibre is
// the base; layers arriving from the worker are mounted here and the registry
// is the app's source of truth for what is on the map (worker-protocol §3:
// the layer registry lives main-side).

import type { BBox, CogStretch, StacItem } from "../worker/protocol.ts";

export type LayerProvenance = "stac" | "local" | "plugin" | "openeo";

/**
 * What "zoom to layer" can aim at: the layer's own extent, or "none" once
 * every source of one (the file, the provenance Item) has failed.
 */
export type LayerExtent = [number, number, number, number] | "none";

interface MapLayerBase {
  /** Worker-side layer request id — the `layerAdded` ack key. */
  requestId: string;
  /** Main-thread layer id (what the worker's addLayer resolves with). */
  id: string;
  name: string;
  provenance: LayerProvenance;
  opacity: number;
  /** A paint flip, never a removal: bytes, rank and export buttons all survive. */
  visible: boolean;
  runId: string;
  /** The provenance Item the layer arrived with (ADR-0005); retained for export. */
  item?: StacItem;
}

/** A worker-rendered PNG, placed by its bbox (MapLibre image source). */
export interface PngLayer extends MapLayerBase {
  kind: "png";
  url: string;
  bbox: BBox;
  /** The exact bytes the worker encoded — kept so the download is not a re-render. */
  bytes: ArrayBuffer;
}

/** A COG the script produced or read, drawn by deck.gl on the GPU. It carries
 *  its own georeferencing, so there is no bbox: the layer reprojects from the
 *  file (that is why COG bytes go straight to `COGLayer`, worker-protocol §2).
 *  `stretch` is the script's explicit {min,max,nodata} (docs/adr/0021); absent
 *  min/max fall back to the file's stored band-1 statistics, then identity;
 *  absent nodata falls back to the file's own nodata tag. */
export interface CogLayer extends MapLayerBase {
  kind: "cog";
  bytes: ArrayBuffer;
  stretch?: CogStretch;
}

export type MapLayer = PngLayer | CogLayer;

export function layerProvenance(item: { properties: { processed_by?: unknown } }): LayerProvenance {
  const value = item.properties.processed_by;
  return value === "stac" || value === "plugin" || value === "openeo" ? value : "local";
}
