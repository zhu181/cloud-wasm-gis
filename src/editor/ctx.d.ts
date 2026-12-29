// Hand-maintained script-facing declarations for the ctx runtime
// (docs/worker-protocol.md §4; contract: docs/ctx-api.md, pinned v1).
// M1 subset — grows with each milestone.
//
// Injected into Monaco via addExtraLib on both language defaults
// (editor/monaco.ts) and imported type-only by worker/runner/ctx.ts, so the
// completion surface the editor shows and the implementation surface the
// worker enforces are checked against one file. A drift-guard test
// (tests/ctx-types.test.ts) pins this file to docs/ctx-api.md wording.

type BBox = [west: number, south: number, east: number, north: number];

interface GeoJSONGeometry {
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

interface StacItem {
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

interface ItemCollection {
  type: "FeatureCollection";
  items: StacItem[];
  matched: number; // server-side total when known
  next?: string; // opaque cursor; pass back to ctx.stac.search
}

interface CogBytes {
  data: ArrayBuffer;
  item: StacItem | null; // provenance survives every step
  bytes: number; // for the memory budget
}

/** An open in-memory COG. Wraps a wasm GeoTiffReader; the runner disposes it at
 *  run end even if the script forgets (ctx-api §9), and `dispose()` frees it
 *  early. */
interface RasterHandle {
  readonly width: number;
  readonly height: number;
  readonly bands: number;
  readonly epsg: number | undefined;
  readonly nodata: number | undefined;
  readonly transform: Float64Array; // [x0, pxW, rowRot, y0, colRot, pxH]
  dispose(): void;
}

interface RasterWindow {
  values: Float64Array; // row-major, width*height
  width: number;
  height: number;
  transform: Float64Array; // [x0, pxW, skewX, y0, skewY, -pxH] — the window's geotransform
  /** Ground sample distance of the returned pixels, in the raster's CRS units
   *  (degrees for a geographic CRS). Derived from `transform[1]`: it is the
   *  actual resolution of `values`, which may be coarser than the `size`
   *  requested when `window()` fell back to an overview level. */
  pixelSize: number;
  bbox: BBox; // WGS84 envelope actually covered (after clamping to the image)
  epsg: number | undefined;
  nodata: number | undefined;
}

type CtxErrorCode =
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
  | "UNSUPPORTED" // ctx.run id outside V1ToolId (ctx-api §5, §10.7)
  | "EMPTY_RESULT"; // a tool that should have written a file wrote none (§10.7)

class CtxError extends Error {
  code: CtxErrorCode;
  hint?: string; // one-line actionable text for the UI
  cause?: unknown;
}

interface LogApi {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
  progress(fraction: number, label?: string): void; // 0..1, throttled to 10 Hz
}

interface StacApi {
  search(q: {
    bbox: BBox;
    datetime?: string; // ISO instant or range
    collections?: string[];
    limit?: number; // default 20, max 100
    query?: Record<string, unknown>; // e.g. { "eo:cloud_cover": { lt: 20 } }
    /** Catalogue-side ordering (#74): [{ field: "properties.eo:cloud_cover",
     *  direction: "asc" }]. Unset means the server's order. */
    sortby?: { field: string; direction: "asc" | "desc" }[];
    cursor?: string;
  }): Promise<ItemCollection>;
}

interface RasterApi {
  /** The primary read path. Given an item, streams header + needed tiles
   *  only; given bytes, decodes in place. */
  window(
    source: StacItem | CogBytes | ArrayBuffer,
    q: {
      asset?: string; // item path only; default "visual" | first raster asset
      bbox?: BBox; // WGS84; reprojected to the raster CRS internally
      level?: number; // overview index; inferred from window size
      size?: number; // target longest edge in px; picks the overview
    },
  ): Promise<RasterWindow>;

  /** Whole-file fetch of one asset's COG bytes — the road to
   *  `ctx.map.addLayer(name, bytes)`. Costs the whole file, so `window()` stays
   *  the default read path (ctx-api §3). With `window` (WGS84 bbox) and/or
   *  `level`, the whole file is still fetched, but only the requested window
   *  is decoded and re-encoded as a f64 COG (#75) — a smaller, correctly
   *  georeferenced layer for addLayer. Range-read economics remain in
   *  `window()`; a load without window/level returns the file untouched. */
  load(
    item: StacItem,
    opts?: {
      asset?: string; // default "visual" | first raster asset
      window?: BBox; // decode only this WGS84 window, re-encode as COG
      level?: number; // overview index (0 = full resolution)
    },
  ): Promise<CogBytes>;

  /** Parse in-memory COG bytes into a handle for band reads. The wasm module
   *  loads on first use, so this is async even though the parse itself is a
   *  synchronous kernel call (ctx-api §3). Dispose the handle when done. */
  open(bytes: CogBytes | ArrayBuffer): Promise<RasterHandle>;

  /** One band as row-major f64 — a copy that survives the handle (ctx-api §3).
   *  Normalized (#75): every pixel equal to the file's nodata reads as NaN,
   *  so scripts branch on `Number.isNaN` instead of a sentinel; the handle
   *  still reports the original nodata. */
  readBand(handle: RasterHandle, band: number): Float64Array;

  /** Min/max/mean over a band's valid pixels (NaN and nodata skipped), plus
   *  how many were counted. Band defaults to 0. */
  stats(
    handle: RasterHandle,
    band?: number,
  ): { min: number; max: number; mean: number; valid: number };

  /** Encode a computed window as a COG — the bytes `ctx.map.addLayer(name,
   *  bytes)` takes (`window.transform` passes through unchanged). `values` are
   *  row-major pixels, band-interleaved when `bands > 1`. The wasm module loads
   *  on first use, so this is async even though the encode itself is a
   *  synchronous kernel call (ctx-api §3). */
  writeCOG(q: {
    values: Float64Array;
    width: number;
    height: number;
    bands?: number; // default 1
    epsg: number; // 1..65535
    transform: Float64Array; // [x0, pxW, rowRot, y0, colRot, pxH]
    nodata?: number;
    compression?: "deflate" | "lzw" | "none"; // default "deflate"
    /** Sample type. "f64" (default) is lossless — for export and `window()`
     *  round-trips. The COG render pipeline (docs/adr/0021) draws every
     *  sample format, but only u8/u16 upload as normalized textures; f64
     *  re-uploads as 32-bit floats (sampler2D cannot read uint textures).
     *  "u8"/"u16" `values` must be whole numbers in 0..255 / 0..65535. */
    dtype?: "f64" | "u8" | "u16";
  }): Promise<ArrayBuffer>;
}

/** One-band image produced by a run. Values are aligned with the declared
 *  bbox: row 0 is north, column 0 is west. */
interface MapImage {
  values: Float64Array | ArrayLike<number>;
  width: number;
  height: number;
}

interface MapApi {
  /** Renders an image to a PNG in the worker and hands it to the main thread,
   *  which mounts it as a map layer. Resolves with the layer id once the layer
   *  is on the map (the protocol round-trip, worker-protocol §2). */
  addLayer(
    name: string,
    image: MapImage,
    opts: {
      bbox: BBox; // where the pixels go, WGS84 — use window.bbox
      palette?: "ndvi" | "gray"; // default "gray"
      min?: number; // default: palette-dependent (ndvi −1..1, gray from data)
      max?: number;
      opacity?: number; // 0..1, default 1
      /** Provenance for the layer's STAC item; default: a synthesized
       *  `local://<runId>/<name>` item with processed_by "local". Pass the
       *  `item` a plugin/tool returned to keep `processed_by: "plugin"`. */
      item?: StacItem;
    },
  ): Promise<string>;
  /** Draws COG bytes on the GPU (deck.gl): e.g. `ctx.raster.writeCOG(...)` or a
   *  file from `ctx.plugin.run(...).files`. The file is placed by its own
   *  georeferencing; it must be a real COG (tiled, with GeoTIFF tags).
   *  Pass `min`/`max` to stretch the display range and `nodata` to make those
   *  pixels transparent (docs/ctx-api.md §3b); omitted fields fall back to
   *  the file's stored band-1 statistics, then its nodata tag, then a
   *  float-identity ramp. */
  addLayer(
    name: string,
    cog: ArrayBuffer,
    opts?: {
      bbox?: BBox; // provenance only; does not place the layer
      opacity?: number; // 0..1, default 1
      item?: StacItem; // provenance; pass the plugin/tool item to keep its processed_by
      min?: number; // display-range stretch, docs/adr/0021
      max?: number;
      nodata?: number; // default: the file's nodata tag, else none
    },
  ): Promise<string>;
  /** Fits the map to a WGS84 box — the script's own output, or the AOI it read.
   *  Resolves once the main thread has moved the map (worker-protocol §2), so
   *  an `await` is ordered with the next statement. */
  fit(bbox: BBox, opts?: { padding?: number; maxZoom?: number }): Promise<void>;
}

/** The v1 kernel surface: the full geolibre-wasm catalogue behind one adapter
 *  (ADR-0020, #76), with five curated ids as sugar over it. */
type V1ToolId =
  | "raster_calculator"
  | "reproject_raster"
  | "extract_cog_subset"
  | "clip_raster_to_polygon"
  | "raster_summary_stats";

interface ToolResult {
  exitCode: number; // 0 on success; a non-zero exit throws TOOL_FAILED instead
  stdout: string[]; // the tool's console lines, in order (capped at 64 KiB)
  files: Record<string, ArrayBuffer>; // output files, keyed by path relative to /work
  item: StacItem; // provenance: tool, manifest version, script hash, parents
}

interface RunApi {
  /** The curated five with the kernel's own one-line summaries. */
  listTools(): Promise<{ id: V1ToolId; summary: string }[]>;
  /** Runs one tool from the catalogue (all 1066 ids). `params` is the tool's
   *  manifest, strictly: an unknown key, an out-of-range enum value or a
   *  string where the manifest says number is an error, never a coercion.
   *  Raster/vector bytes go in as ArrayBuffer (placed under /work); a missing
   *  output is injected. A Tool can only touch /work, outputs are capped at 50
   *  files / 256 MiB per run, and there is no security sandbox. */
  tool(id: string, params?: Record<string, unknown>): Promise<ToolResult>;
  /** Cell-by-cell band math: 'nir'/'red' in `expression` refer to `inputs` keys. */
  rasterCalculator(q: {
    expression: string;
    inputs: Record<string, ArrayBuffer>; // band name → COG bytes
    output?: string; // file name, default "calculator.tif"
    /** @deprecated ignored — georeferencing comes from the input COGs. */
    epsg?: number;
    /** @deprecated ignored — see epsg. */
    transform?: Float64Array;
    /** @deprecated ignored — set NoData on the inputs instead. */
    nodata?: number;
  }): Promise<CogBytes>;
}

interface PluginResult {
  code: number; // return of wasi.start(); -1 when it trapped
  stdout: string[]; // the plugin's stdout lines, in order
  stderr: string[];
  files: Record<string, ArrayBuffer>; // harvested from /work, nested paths survive
  trap: string | null; // "unreachable", "called unreachable", ...; null on a clean _start
  item: StacItem; // provenance: processed_by "plugin", assets `local://<runId>/<path>`
}

interface PluginApi {
  /** Names added with the page's "Add .wasm" button in this session. */
  list(): string[];
  /** Run a user-dropped .wasm. Inputs land in /work; outputs are harvested
   *  recursively. A non-zero exit is a result, not a throw: read `code`. */
  run(
    wasm: ArrayBuffer | string, // bytes, or the name the plugin was added under
    opts: {
      tool: string; // argv[1]
      args?: string[]; // appended after the tool id
      params?: unknown; // written to /work/params.json
      input?: Record<string, ArrayBuffer>; // mounted readonly at /work/<name>
    },
  ): Promise<PluginResult>;
}

/** The openEO batch-job request body, verbatim: `POST /jobs` takes this. */
interface ProcessGraph {
  process_graph: Record<
    string,
    { process_id: string; arguments: Record<string, unknown>; result?: boolean }
  >;
  title?: string;
}

interface JobHandle {
  readonly id: string;
  status(): Promise<"queued" | "running" | "finished" | "error" | "canceled">;
  logs(): Promise<string[]>;
  result(): Promise<StacItem>; // processed_by "openeo"; assets are presigned URLs
  cancel(): Promise<void>;
}

interface OpenEoApi {
  /** Token-in (ADR-0010). The token comes from the page's login panel; passing
   *  one here overrides it for this session. Never returned, never logged. */
  connect(accessToken?: string): Promise<{ user: string; backend: string }>;
  collections(): Promise<{ id: string; title: string }[]>;
  /** Create and start a batch job on the backend; poll the handle for progress. */
  submit(graph: ProcessGraph): Promise<JobHandle>;
  /** Re-attach to a job created earlier — by `submit` in this run, or by
   *  another page load altogether (ADR-0015). The id is enough: `status()`,
   *  `logs()`, `result()` and `cancel()` are the same calls `submit` returns.
   *  A token is still required, so `connect()` comes first. */
  job(id: string): JobHandle;
  disconnect(): void;
}

interface Ctx {
  readonly v: 1;
  readonly capabilities: { memoryBudget: number; stac: string; raster: string[] };
  /** AbortSignal for libraries that accept one; aborted when the run is cancelled. */
  readonly signal: AbortSignal;
  /** Throws CtxError "CANCELED" if the run was cancelled. */
  checkCancel(): void;
  readonly log: LogApi;
  readonly stac: StacApi;
  readonly raster: RasterApi;
  readonly map: MapApi;
  readonly run: RunApi;
  readonly plugin: PluginApi;
  readonly openeo: OpenEoApi;
}

declare global {
  // The script runtime injects this; scripts use it directly.
  var ctx: Ctx;
}

export type {
  BBox,
  CogBytes,
  Ctx,
  CtxError,
  CtxErrorCode,
  GeoJSONGeometry,
  ItemCollection,
  JobHandle,
  LogApi,
  MapApi,
  MapImage,
  OpenEoApi,
  PluginApi,
  PluginResult,
  ProcessGraph,
  RasterApi,
  RasterHandle,
  RasterWindow,
  RunApi,
  StacApi,
  StacItem,
  ToolResult,
  V1ToolId,
};
