// The worker postMessage protocol — the single source of the wire format
// (docs/worker-protocol.md §2, resolves #11). Both sides import it; it stays
// dependency-free so it type-checks on both sides of the boundary.
//
// Transfer rules (docs/worker-protocol.md §2 "Transferables"):
// - every ArrayBuffer reachable from a message is transferred via
//   collectBuffers() (worker.postMessage(msg, collectBuffers(msg)));
// - typed-array views NEVER cross the boundary — collectBuffers() throws on
//   any view, so a broken rule fails loudly instead of degrading to a
//   structured clone of the whole backing slab.

/** Correlation id for run-scoped messages; a uuid generated main-side. */
export type RunId = string;

/** WGS84 [west, south, east, north] in degrees (docs/ctx-api.md §0). */
export type BBox = [west: number, south: number, east: number, north: number];

/** Minimal structural GeoJSON geometry (dependency-free wire shape). */
export interface GeoJSONGeometry {
  type:
    | "Point"
    | "LineString"
    | "Polygon"
    | "MultiPoint"
    | "MultiLineString"
    | "MultiPolygon"
    | "GeometryCollection";
  coordinates?: unknown;
  geometries?: unknown;
}

export interface GeoJSONFeatureCollection {
  type: "FeatureCollection";
  features: unknown[];
}

/** ADR-0005 normalised STAC Item (docs/ctx-api.md §1). */
export interface StacItem {
  type: "Feature";
  id: string;
  collection: string;
  bbox: BBox;
  geometry: GeoJSONGeometry | null;
  properties: {
    datetime: string; // ISO 8601
    processed_by: "stac" | "local" | "plugin" | "openeo";
    [key: string]: unknown; // eo:cloud_cover, gsd, platform, ...
  };
  assets: Record<string, { href: string; type?: string; roles?: string[] }>;
}

export interface ItemCollection {
  type: "FeatureCollection";
  items: StacItem[];
  matched: number; // server-side total when known
  next?: string; // opaque cursor; pass back to ctx.stac.search
}

export interface CogBytes {
  data: ArrayBuffer;
  item: StacItem | null; // provenance survives every step
  bytes: number; // for the memory budget
}

/** ctx-api.md §9 error union, including the protocol-level "CANCELED". */
export type CtxErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "NETWORK"
  | "RANGE_UNSUPPORTED"
  | "DECODE"
  | "TOOL_FAILED"
  | "PLUGIN_TRAP"
  | "OPONEO_AUTH"
  | "QUOTA"
  | "CANCELED"
  | "INTERNAL"
  | "UNSUPPORTED"
  | "EMPTY_RESULT";

export interface ErrorPayload {
  code: CtxErrorCode;
  message: string;
  hint?: string;
  cause?: string; // stringified original, for the console pane only
  // The wasm heap ran out (#71, ctx-api §10 rule 6): main replaces the worker
  // after delivering this message, because a guest that trapped on allocation
  // leaves the instance unusable. Never set on plugin-budget kills.
  oom?: boolean;
}

export type LayerPayload =
  | { kind: "cog"; bytes: ArrayBuffer; stretch?: CogStretch } // → COGLayer (MapboxOverlay)
  | { kind: "png"; png: ArrayBuffer; bbox: BBox } // → MapLibre image source
  | { kind: "geojson"; fc: GeoJSONFeatureCollection }; // → GeoJSON source

/** Explicit display range for COG bytes (docs/adr/0021): values below `min`
 *  or above `max` clamp to the ends, pixels equal to `nodata` draw
 *  transparent. All fields optional; the pipeline falls back to the file's
 *  own tags for whatever is not given. */
export interface CogStretch {
  min?: number;
  max?: number;
  nodata?: number;
}

/** Main → worker. */
export type ToWorker =
  | { type: "init"; accessToken: string | null; backendUrl: string | null } // token + optional proxy
  | { type: "openEOConnect"; runId: RunId; token: string } // re-connect with a fresh token
  | { type: "run"; runId: RunId; code: string }
  | { type: "plugin"; name: string; wasm: ArrayBuffer } // upload; transferred, kept for the worker's lifetime
  | { type: "cancel"; runId: RunId }
  | { type: "layerAdded"; runId: RunId; layerRequestId: string; layerId: string }
  // Sent after the map has actually moved, not when main receives `fit`: the
  // script's await is meant to be ordered with the next statement.
  | { type: "fitDone"; runId: RunId; fitRequestId: string };

/** Worker → main. */
export type FromWorker =
  | { type: "ready"; protocol: 1 }
  | { type: "progress"; runId: RunId; fraction: number; label?: string }
  // _start is one synchronous call, so this is the main thread's only chance
  // to arm a wall-clock watchdog (worker-protocol §2 "Worker death").
  | { type: "pluginStarted"; runId: RunId; tool: string }
  | {
      type: "log";
      runId: RunId;
      level: "debug" | "info" | "warn" | "error";
      message: string;
      data?: unknown;
    }
  | {
      type: "layer";
      runId: RunId;
      layerRequestId: string;
      payload: LayerPayload;
      item: StacItem;
      name: string;
      style?: unknown;
    }
  | { type: "result"; runId: RunId; item: StacItem; stdout: string[]; durationMs: number }
  | {
      // ctx.map.fit: a viewport change, so nothing crosses but numbers and the
      // padding/maxZoom the script chose (ctx-api §3b).
      type: "fit";
      runId: RunId;
      fitRequestId: string;
      bbox: BBox;
      padding?: number;
      maxZoom?: number;
    }
  | { type: "error"; runId: RunId; error: ErrorPayload };

/**
 * Walks a protocol message and returns every ArrayBuffer reachable from it,
 * for worker.postMessage(msg, collectBuffers(msg)). Throws on any
 * typed-array view or DataView: views must never cross the boundary
 * (transferring view.buffer would detach memory the worker still holds).
 */
export function collectBuffers(value: unknown): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (ArrayBuffer.isView(node)) {
      throw new Error(
        `typed-array view (${node.constructor.name}) at the protocol boundary: transfer whole ArrayBuffers, never views (docs/worker-protocol.md §2)`,
      );
    }
    if (node instanceof ArrayBuffer) {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const item of Object.values(node as Record<string, unknown>)) walk(item);
  };
  walk(value);
  return out;
}
