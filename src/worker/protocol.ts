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
}

export type LayerPayload =
  | { kind: "cog"; bytes: ArrayBuffer } // → deck.gl COGLayer (MapboxOverlay)
  | { kind: "png"; png: ArrayBuffer; bbox: BBox } // → MapLibre image source
  | { kind: "geojson"; fc: GeoJSONFeatureCollection }; // → GeoJSON source

/** Main → worker. */
export type ToWorker =
  | { type: "init"; accessToken: string | null; backendUrl: string | null } // token + optional proxy
  | { type: "openEOConnect"; runId: RunId; token: string } // re-connect with a fresh token
  | { type: "run"; runId: RunId; code: string }
  | { type: "plugin"; name: string; wasm: ArrayBuffer } // upload; transferred, kept for the worker's lifetime
  | { type: "cancel"; runId: RunId }
  | { type: "layerAdded"; runId: RunId; layerRequestId: string; layerId: string }
  // The answer to the worker's `ai:complete` (see FromWorker): a refusal, or
  // the model's text. The worker decodes it — the tool allowlist is its own.
  | { type: "ai:response"; requestId: string; envelope: string }
  | { type: "ai:refused"; requestId: string; reason: string; status: number };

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
      // Set when the run had already asked the model before drawing this layer:
      // the Layer panel marks it `ai` (design/ai-tools.md §5). One flag, one
      // meaning — provenance of the pixels (`provenance`) stays a separate fact.
      ai?: true;
      payload: LayerPayload;
      item: StacItem;
      name: string;
      style?: unknown;
    }
  | {
      type: "result";
      runId: RunId;
      item: StacItem;
      stdout: string[];
      durationMs: number;
      /** The run's plan came from the model (design/ai-tools.md §5). */
      aiUsed?: true;
    }
  | { type: "error"; runId: RunId; error: ErrorPayload }
  // ctx.ai.writeTask (docs/worker-protocol.md §2 `ai:complete`): the worker
  // asks main, because only main knows the origin, the proxy and consent.
  | {
      type: "ai:complete";
      runId: RunId;
      requestId: string; // not runId: one run may ask twice
      tool: "writeTask";
      input: { bbox: BBox; goal: string };
    };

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
