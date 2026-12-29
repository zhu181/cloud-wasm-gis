# `ctx` v1 — the script-facing contract

Status: **pinned v1** (resolves #8; raster reads go through `await ctx.raster.window(...)`). This file *is* the source of truth: the Monaco `ctx.d.ts` shipped to the
editor must declare every member below, and the worker implements them literally — `tests/ctx-types.test.ts` reads these declarations and fails when the two
drift. Signatures marked **[pinned]** are copied from a real package (see `research/`), not invented.

## 0. Conventions

| Rule | Detail |
|---|---|
| Coordinates | `[lon, lat]` WGS84 degrees, `BBox = [west, south, east, north]`. Never UTM, never pixel space. |
| Bytes | `ArrayBuffer`. Never a `Uint8Array` **view** at a package boundary — `COGInput` has no `Uint8Array` and a view fails late inside tile decode. Internal reads may use views; anything crossing to a renderer is a whole buffer. |
| Results | Every fetch, tool, plugin and job result normalises to an **ADR-0005 STAC Item**: `id`, `collection`, `bbox`, `properties.datetime`, `properties.processed_by` (`"stac" \| "local" \| "plugin" \| "openeo"`), and `assets[key].href`. |
| Async | Everything that touches network, wasm or disk is `Promise`-returning and cancel-aware (§7). |
| Determinism | `ctx` exposes no DOM, no `window`, no `document`, no direct `fetch`. `fetch` is shadowed (§8). |
| Version | `ctx.v === 1`; `ctx.capabilities` is a stable feature list a script may branch on. |

## 1. Types

```ts
type BBox = [west: number, south: number, east: number, north: number];

interface StacItem {
  type: "Feature";
  id: string;
  collection: string;
  bbox: BBox;
  geometry: GeoJSONGeometry | null;
  properties: {
    datetime: string;                       // ISO 8601
    processed_by: "stac" | "local" | "plugin" | "openeo";
    [k: string]: unknown;                   // eo:cloud_cover, gsd, platform, ...
  };
  assets: Record<string, { href: string; type?: string; roles?: string[] }>;
}

interface ItemCollection {
  type: "FeatureCollection";
  items: StacItem[];
  matched: number;                          // server-side total when known
  next?: string;                            // opaque cursor; pass back to ctx.stac.search
}

interface CogBytes {
  data: ArrayBuffer;
  item: StacItem | null;                    // provenance survives every step
  bytes: number;                            // for the memory budget in §9
}

interface RasterHandle {                    // wraps GeoTiffReader; owns wasm memory
  readonly width: number;
  readonly height: number;
  readonly bands: number;
  readonly epsg: number | undefined;
  readonly nodata: number | undefined;
  readonly transform: Float64Array;         // [x0, pxW, 0, y0, 0, -pxH]
  dispose(): void;
}

interface RasterWindow {
  values: Float64Array;                     // row-major, width*height
  width: number; height: number;
  transform: Float64Array;                  // geotransform of the window — [x0, pxW, 0, y0, 0, -pxH]
  /** Ground sample distance of the returned pixels, in the raster's CRS units
   *  (degrees for a geographic CRS). Derived from `transform[1]`: the actual
   *  resolution of `values`, which may be coarser than the `size` requested
   *  when `window()` fell back to an overview level. */
  pixelSize: number;
  bbox: BBox;                               // WGS84 envelope actually covered (after clamping)
  epsg: number | undefined;
  nodata: number | undefined;
}
```

## 2. `ctx.stac` — catalogue access

```ts
interface StacApi {
  search(q: {
    bbox: BBox;
    datetime?: string;                      // ISO instant or range
    collections?: string[];                 // default ["sentinel-2-c1-l2a"]
    limit?: number;                         // default 20, max 100
    query?: Record<string, unknown>;        // e.g. { "eo:cloud_cover": { lt: 20 } }
    sortby?: { field: string; direction: "asc" | "desc" }[];   // catalogue ordering (#74)
    cursor?: string;
  }): Promise<ItemCollection>;

  item(id: string, opts?: { collection?: string }): Promise<StacItem>;

  /** The asset URL a raster read should use, signed if the catalogue requires it. */
  asset(item: StacItem, key: string): Promise<string>;
}
```

**Status: `search()` in v1; `item()` and `asset()` not in v1.** `item()` is a one-id fetch; `asset()` would
return the asset URL a raster read should use — signing is catalogue-specific (Planetary Computer SAS lives
15–45 min) and must never be a script's job. Neither is implemented today: `ctx.raster.window(item)` resolves
the asset itself, so a script never needs the URL, and `search()` is how an item is found.

**Minimal return** (`ctx.stac.search({bbox: [116, 39, 117, 40]})`):
```json
{
  "type": "FeatureCollection",
  "items": [
    {
      "id": "S2B_MSIL2A_20260115T103000",
      "bbox": [116.2, 39.8, 116.5, 40.1],
      "properties": { "datetime": "2026-01-15T10:30:00Z" }
    }
  ],
  "matched": 23,
  "next": "eyJjc3J... "
}
```
`items` holds `StacItem[]` (each with `id`, `properties.datetime`, `bbox` …). `search()` always returns `items`
(possibly empty) — it is never `undefined`. `matched` is the server-side total when known; `next` is an opaque
cursor to pass back as `cursor` for the next page.

## 3. `ctx.raster` — COG reading

```ts
interface RasterApi {
  /** The primary path. Given an item, streams header + needed tiles only; given bytes, decodes in place. */
  window(source: StacItem | CogBytes | ArrayBuffer, q: {
    asset?: string;                          // item path only; default "visual" | first raster asset
    bbox?: BBox;                             // WGS84; reprojected to the raster CRS internally
    level?: number;                          // overview index; inferred from `size` when omitted; `level`
                                             // wins over `size` when both are given
    size?: number;                           // target longest edge in px (default 1024); picks the coarsest
                                             // overview whose longest edge still covers the target. Use
                                             // `window.pixelSize` to tell whether `size` was met or degraded.
  }): Promise<RasterWindow>;

  /** Whole-file fetch. Only when a script truly needs every band of every pixel (e.g. global stats).
   *  With `window`/`level`, the whole file is still fetched (same cost, so the budget check is honest),
   *  but only the requested window is decoded and re-encoded as a f64 COG (#75) — hand it straight to
   *  `ctx.map.addLayer`. A load without window/level returns the file untouched. */
  load(item: StacItem, opts?: {
    asset?: string;                          // default "visual" | first raster asset
    window?: BBox;                           // WGS84; decode + re-encode only this window
    level?: number;                          // overview index; 0 = full resolution
  }): Promise<CogBytes>;

  /** Open in-memory COG bytes as a band-readable handle. The parse is a synchronous
   *  kernel call, but the wasm module loads on first use, so the method is async
   *  (like writeCOG). The handle is disposed at run end unless the script disposes it. */
  open(bytes: CogBytes | ArrayBuffer): Promise<RasterHandle>;

  readBand(handle: RasterHandle, band: number): Float64Array;      // [pinned] read_band_f64, nodata → NaN (#75)

  stats(handle: RasterHandle, band?: number): { min: number; max: number; mean: number; valid: number };

  /** Encode a window as a COG — the bytes `ctx.map.addLayer(name, bytes)` takes
   *  (with `dtype` "u8"/"u16": deck.gl draws unsigned integers only; the default
   *  "f64" is the lossless export encoding). `transform` is the window
   *  geotransform (`window.transform`, passed straight through); `values` are
   *  row-major pixels, band-interleaved when `bands > 1`. The encode itself is a
   *  synchronous kernel call; the wasm module loads on first use, so the method
   *  is async. */
  writeCOG(q: {
    values: Float64Array;
    width: number; height: number; bands?: number;   // bands default 1
    epsg: number;                                    // 1..65535
    transform: Float64Array;                         // [x0, pxW, rowRot, y0, colRot, pxH]
    nodata?: number;
    compression?: "deflate" | "lzw" | "none";        // default "deflate"
    dtype?: "f64" | "u8" | "u16";                    // default "f64"
  }): Promise<ArrayBuffer>;                                          // [pinned] CogBuilder
}
```

**Choosing `window()` vs `ctx.run`** — `window()` plus hand math is the low-level path: you request a bbox/`size`
and get raw pixels back, which you index yourself. `ctx.run(id, …)` (§5) is the high-level pipeline: a prebuilt
toolchain that returns a STAC item + map layer directly. Prefer `ctx.run` when a pipeline exists for your analysis;
drop to `window()` when you need a custom computation or a resolution no `run` exposes. The full tool list is
`get_ctx_api("tools")` (1066 entries); `ctx.stac.search` (§2) is how you find the item to read.

Rules the implementation must honour:

- `window()` is the default read path and **does the network itself**: item → `asset()`-signed URL → header probe
  (256 KiB, doubling, cap 8 MiB — the `openCogStream` loop of `tools.mjs:723-745`), then `fetch` with `Range`
  asserting `206`, then per-tile fetch via `CogStream.tiles_for_window()` + `decode_tile_f64()` [pinned], mosaicked
  with edge clipping (border tiles are full-size, per `research/geolibre-wasm-api.md`). A `200` reply to a range
  request is `RangeUnsupported` (§6), not a silent full download. When the optional thin backend is configured
  and the asset host is CORS-closed (CDSE's presigned S3 families), the probe and every tile fetch go through
  `{backendUrl}/api/fetch?url=…` instead of the origin — same `206` assertion, so a proxy that drops `Range`
  fails loudly rather than streaming the whole file (`docs/thin-backend.md` §3, the two-way criterion). The whole-file `load()` path exists for scripts
  that genuinely need every pixel; it must not be what a bbox AOI flows through.
- `open()` produces a handle holding wasm memory; the runner disposes it at script end even if the script
  forgets (§9). `window()` returns plain values, not a handle.
- `readBand` is blocking: it returns a plain `Float64Array` copy that survives the handle. It refuses a
  disposed handle and an out-of-range band (`INVALID_INPUT`), and a band bigger than the memory budget is
  `QUOTA`.
- `window()` keeps the raster's raw `nodata` values and reports them in `window.nodata` (an L2A sentinel `0`
  means "no valid observation", not zero reflectance); it does **not** remap nodata to `NaN`. Use `readBand`
  when you need nodata → `NaN`, or map `window().nodata` onto `NaN` yourself before computing indices.
- `stats` skips `NaN` and the raster's `nodata` value and counts only valid pixels; a band with none is
  `INVALID_INPUT`, never a `NaN` range dressed up as numbers.
- `writeCOG` encodes through the pinned `CogBuilder` (tiled, with overviews and GDAL ghost metadata), so its
  bytes are a real COG — any downstream reader takes them unchanged. Shape, values length, `epsg`, `transform`,
  `compression` and `dtype` are validated before the wasm call (`INVALID_INPUT`); the pixel array and the
  encoded bytes are budget-checked (`QUOTA`); the builder is disposed in a `finally`. A rotated `transform` is
  refused rather than silently flattened: a COG's `ModelPixelScale` has no rotation term.
  The COG render pipeline (docs/adr/0021) draws every sample format: u8/u16 upload as normalized textures,
  every other format (including the f64 default) uploads raw as 32-bit floats. `dtype` "u8" / "u16" still
  require whole-number `values` (and `nodata`) in range — writeCOG refuses to truncate silently — but are no
  longer needed for a drawable layer. The default "f64" stays lossless: export it, chain it into
  `ctx.plugin.run`, read it back with `window(bytes)`, or hand it straight to `ctx.map.addLayer` (§3b).

## 3b. `ctx.map` — layers produced by a run

```ts
interface MapImage { values: Float64Array | ArrayLike<number>; width: number; height: number; }

interface MapApi {
  addLayer(
    name: string,
    image: MapImage,
    opts: {
      bbox: BBox; palette?: "ndvi" | "gray"; min?: number; max?: number; opacity?: number;
      item?: StacItem;                       // provenance; default a synthesized local item
    },
  ): Promise<string>;                        // resolves with the main-thread layer id

  /** COG bytes are drawn on the GPU, not re-encoded into a PNG. */
  addLayer(name: string, cog: ArrayBuffer, opts?: {
    bbox?: BBox; opacity?: number; item?: StacItem;
    min?: number; max?: number; nodata?: number;   // display stretch (ADR-0021)
  }): Promise<string>;

  /** Fits the map to a WGS84 box — the script's own output, or the AOI it read.
   *  Resolves once the main thread has moved the map (worker-protocol §2), so
   *  an `await` is ordered with the next statement. */
  fit(bbox: BBox, opts?: { padding?: number; maxZoom?: number }): Promise<void>;
}
```

- Values are row-major, north-up; `bbox` says where the pixels go in WGS84 — pass `window.bbox`, which is the
  window's **actual** extent after clamping to the image (not the requested bbox).
- `NaN` renders transparent (nodata and 0-denominator NDVI land here).
- The worker colour-maps and encodes a PNG, posts the `layer` message (§ worker-protocol), and resolves once the
  main thread acks with `layerAdded` (worker-protocol §2). The layer registry is main-side (worker-protocol §3).
- `palette: "ndvi"` fixes the scale to −1..1; `"gray"` (default) stretches to the data range unless `min`/`max`
  are given. Returned layer ids are opaque strings for `ctx.log` and later removal.
- `opts.item` is the layer's provenance (ADR-0005). Leave it out and the worker synthesizes a
  `local://<runId>/<name>` item with `processed_by: "local"`; pass the `item` a plugin or tool returned and the
  layer panel shows `processed_by: "plugin"` with that item's assets — which is what keeps attribution intact
  for `ctx.map.addLayer("out", result.files["out.tif"], { item: result.item })`.
- The `ArrayBuffer` overload takes whole-file GeoTIFF bytes — e.g.
  `(await ctx.raster.load(item, { asset: "scl" })).data`, or a file from `ctx.plugin.run(...).files`. The bytes
  go to the main thread untouched and deck.gl's `COGLayer` tiles them from the file's own georeferencing, so
  **`bbox` cannot place a COG**: it only lands in the provenance item, and the worker parses no header (that
  would pull the 6.8 MiB lib wasm to learn something nothing reads at this point).
  A PNG layer without `bbox` is `INVALID_INPUT`.
- `min`/`max` set an explicit display stretch; when omitted the pipeline stretches from the file's stored
  band-1 statistics (GDALMetadata), falling back to the samples' own 0–1 / raw float identity when the file
  stores none (#94). `nodata` makes those pixels transparent (the file's own nodata tag when omitted). They reach
  the GPU through the layer payload → registry layer → deck layer; the custom render pipeline
  (ADR-0021) applies them, so float COGs paint stretched instead of near-black or not at all.
- Buffers cross by transfer in both directions (worker-protocol §2), so `addLayer` **takes ownership of the
  `ArrayBuffer` it is handed**: it is detached inside the worker's `post`, when the `layer` message is sent with
  the buffer in its transfer list — before `layerAdded` acks, not when the promise resolves — and the worker does
  not clone it. Drawing the same bytes twice is `INVALID_INPUT` ("these bytes were already handed to addLayer;
  load them again") — load the asset again for a second layer.
- `fit` is the script's half of the Layers panel's "Zoom to layer" (#47): the same `fitBounds` call and the same
  defaults, `padding` 48 px and `maxZoom` 14. It moves the viewport and nothing else — no layer, source or item
  is touched — so a human may pan away from the box immediately afterwards. The promise resolves once the map
  has actually moved (worker-protocol §2), which is what makes `await ctx.map.fit(box)` after an `addLayer`
  show the layer the run just produced.

**Status (M2 slice 3): both `addLayer` paths and `fit` are implemented.** `src/worker/runner/map.ts` prunes values into a
PNG (`renderPng`) or wraps bytes as a `cog` payload (threading `{min, max, nodata}` when given); `src/map/render.ts`
lazily loads `@deck.gl/mapbox` + `@developmentseed/deck.gl-geotiff` on the first COG layer (never in the first paint),
mounts one `MapboxOverlay` over MapLibre, and hands each opened COG source to its own render pipeline
(`src/map/cog-pipeline.ts`, ADR-0021) with user `getTileData`/`renderTile`/`onTileUnload` props — so every sample
format draws, the explicit stretch and nodata filter reach the shader, and tile textures are destroyed on unload.
`ctx.raster.load` is implemented in whole-file form and, since #75, with
`window`/`level`: the whole asset is fetched, the requested window decoded, and the window re-encoded as a
f64 COG for `ctx.map.addLayer` (range-read economics stay in `ctx.raster.window`). `readBand` normalizes
nodata to `NaN`, so scripts never branch on a file's sentinel value.

## 4. `ctx.vector`

```ts
interface VectorApi {
  load(item: StacItem, opts?: { asset?: string }): Promise<GeoJSONFeatureCollection>;
  parse(bytes: ArrayBuffer, format?: "geojson" | "arrow" | "binary"): GeoJSONFeatureCollection;
  bbox(fc: GeoJSONFeatureCollection): BBox;
  count(fc: GeoJSONFeatureCollection): number;
}
```

**Status: not in v1.** The shape is reserved for the vector-layer slice; `ctx.vector` is absent from the
runtime and from `ctx.d.ts` until that lands, so no script can reach it today.

## 5. `ctx.run` / `ctx.plugin` — the kernel surface and user WASI modules

The package publishes 1066 callable ids (1063 WASI-native). #12 curated **five** for v1, because probing the shipped runner (`research/geolibre-tool-inventory.md`) showed that 421 of 428 raster-output tools make `--output` optional and return `{"exitCode":0, files:{}}` when it is omitted, that in-place tools (`inplace_add`, …) lose their result to the harvest filter at `tools.mjs:180`, and that argv grammar is per-tool and unvalidated. **#76 then opened the whole catalogue** through a thin adapter whose contract is the generated tool manifest (`src/worker/runner/tool-adapter.ts`, ADR-0020): strict params make "worked" and "produced nothing" distinguishable, per-run caps bound a runaway tool, and every item carries provenance. The five ids remain as sugar over the same adapter.

```ts
/** The five curated ids (#12). Sugar: same adapter, but summaries answer without booting 23 MiB of wasm. */
type V1ToolId =
  | "raster_calculator"        // band math incl. NDVI -> tiled Deflate f32 COG
  | "reproject_raster"         // resample/warp into the map CRS
  | "extract_cog_subset"       // range-subset a remote COG into a COG *file*
  | "clip_raster_to_polygon"   // AOI clip when the input is a polygon, not a bbox
  | "raster_summary_stats";    // count/min/max/mean/stdev/sum

interface ToolResult {
  exitCode: number;                          // [pinned] non-zero throws TOOL_FAILED
  stdout: string[];                          // capped at 64 KiB, with a truncation line
  files: Record<string, ArrayBuffer>;
  item: StacItem;                            // every produced file, as assets
}

interface RunApi {
  listTools(): Promise<{ id: V1ToolId; summary: string }[]>;   // the allowlist, nothing more
  /** Runs one tool from the catalogue (all 1066 ids, #76). `params` is the tool's
   *  manifest, strictly: an unknown key, an out-of-range enum value or a string
   *  where the manifest says number is an error, never a coercion. Raster/vector
   *  bytes go in as ArrayBuffer (placed under /work); a missing output is
   *  injected (extension from the manifest's dataKind). A Tool can only touch
   *  /work; outputs are capped at 50 files / 256 MiB per run. */
  tool(id: string, params?: Record<string, unknown>): Promise<ToolResult>;
  /** NDVI as a tool, for parity with the JS path: expression over named bands. */
  rasterCalculator(q: {
    expression: string;                      // "('nir' - 'red') / ('nir' + 'red')"
    inputs: Record<string, ArrayBuffer>;     // { nir: ..., red: ... }
    output?: string;
    epsg: number; transform: Float64Array; nodata?: number;
  }): Promise<CogBytes>;
}
```

`tool()` is the catalogue bridge (#76), not a curated allowlist. Every id in the generated catalogue is reachable; a typo or an id that is not in the catalogue gets `UNSUPPORTED`, and a manifest-shaped mistake (an unknown param, an enum outside its options, a string where the manifest says number) gets `INVALID_INPUT` *before* the 23 MiB boot — a typo costs nothing.

**Status (M2 slice 1): `ctx.run` is implemented; `ctx.plugin` is slice 2.** `src/worker/runner/kernel.ts` loads
`geolibre-wasm` 1.9.0 lazily on the first `ctx.run` call — neither wasm is fetched before that, so the M1 page
weight and the 2 s budget are unchanged. Amendments this slice pinned in the code:

- **Two error codes were missing from §9** and are now part of the union: `UNSUPPORTED` (an id outside
  `V1ToolId`) and `EMPTY_RESULT` (a tool that should have written a file wrote none). `ctx-api.md` §9, the d.ts
  and the worker protocol carry the same 13.
- **The output-injection rule (§10.7)**: a file-producing tool gets `--output=/work/<id><ext>` injected when the
  caller omits one, where `<ext>` follows the manifest's output `dataKind` (raster/file → `.tif`, table → `.csv`,
  json → `.json`, vector → `.geojson`, …), and the run throws `EMPTY_RESULT` if the harvest is still empty.
  `raster_summary_stats` is file-producing too (its output is a report), so it is no longer exempt.
- **`rasterCalculator`'s `epsg` / `transform` / `nodata` are accepted and ignored** (they are `@deprecated` in the
  d.ts): the kernel takes georeferencing from the input COGs and has no parameter to override it. Passing them
  logs a warning instead of silently dropping the caller's intent.
- **Tool output is not memory-budgeted by the kernel.** §9's `memoryBudget` counts `RasterHandle`s; bytes handed
  to the kernel live in its own linear memory, which exposes no cap. Tool output bytes count when they come back
  as `files` (they are ordinary `ArrayBuffer`s), and `ctx.run.tool` caps one run at 50 files / 256 MiB.
- **Provenance**: tool output is `processed_by: "local"` (it is our kernel, not a user's plugin), and each produced
  file is an asset with href `local://<runId>/<path>` — provenance, not a fetchable address. The bytes are in
  `files`.
- **Assets live in `public/vendor/geolibre-wasm-<version>/`** (copied from `node_modules` by
  `scripts/vendor-wasm.mjs`, run by `predev` / `prebuild` / `pretest`) because the package's `exports` map does not
  expose its wasm files to the bundler.

interface PluginResult {
  code: number;                              // return of wasi.start(); -1 when it trapped
  stdout: string[]; stderr: string[];
  files: Record<string, ArrayBuffer>;
  trap: string | null;                        // "unreachable", "called unreachable", ...
  item: StacItem;
}

interface PluginApi {
  /** Names added with the page's "Add .wasm" button in this session. */
  list(): string[];
  /** Run a user-dropped .wasm (bytes, or the name it was added under).
   *  Inputs land in /work; outputs are harvested recursively. */
  run(wasm: ArrayBuffer | string, opts: {
    tool: string;                             // argv[1]
    args?: string[];                          // appended after tool id
    params?: unknown;                          // written to /work/params.json
    input?: Record<string, ArrayBuffer>;
  }): Promise<PluginResult>;
}
```

Contract details pinned by #5: the preopen is `fds[3]` named exactly `/work`; `argv = ["plugin", tool, ...args]`;
`{ debug: false }` is mandatory; inputs are `readonly` and only fail at write time; harvesting walks nested
directories, so `tiles/15/4779/16383.png` survives; `_start` is synchronous and **cannot be cancelled** — a
plugin that exceeds its wall-clock budget is killed by terminating the worker (§7).

**Status (M2 slice 2): `ctx.plugin` is implemented** — `src/worker/runner/plugin.ts` hosts the module,
`plugin-api.ts` shapes the result. Decisions the code pins, beyond the contract above:

- **`run` also accepts a name**: `run("ndvi.wasm", …)` runs a plugin added with the page's "Add .wasm" button. A
  sandboxed script cannot fetch or read files, so the upload channel (worker-protocol §2 `plugin`) is the only way
  bytes reach it. `list()` names what this session has added; an unknown name is `INVALID_INPUT` with the known
  names in `hint`.
- **`params.json` and the inputs are never harvested back.** They sit in the same `/work` on the way in, so a naive
  walk would report them as plugin output. Only files the plugin created are returned.
- **A non-zero exit and a trap are results, not throws**: `code` and `trap` describe them, `files` still holds
  whatever was written before the failure, and `item` is still built. Only an instantiation failure (a file that is
  not a wasm32-wasip1 module) raises `PLUGIN_TRAP` — nothing in the plugin ran.
- **Asset hrefs stay `local://<runId>/<path>`** with `processed_by: "plugin"`: the distinction a reader needs is
  *who* computed it, and the bytes are in `files` either way.
- **Wall-clock budget: 30 s per `_start`, enforced from the main thread** (`client.ts`). The worker reports
  `pluginStarted` immediately before blocking, main arms a timer, and on expiry terminates and replaces the worker
  (worker-protocol §2 *Worker death*) with `error { code: "PLUGIN_TRAP" }`. A plugin that traps inside wasm does
  **not** cost a worker restart — the trap is caught and returned.
- **Plugin output is not memory-budgeted** for the same reason tool output is not (§9 counts handles and
  `CogBytes`); the harvested files do count once they come back as `ArrayBuffer`s.
- **Bounds are best-effort**: the first produced raster is read with `GeoTiffReader.bounds_lonlat()` (lib wasm only,
  6.8 MB, never the 24 MB CLI), and a non-georeferenced or unreadable output falls back to the null bbox.

## 6. `ctx.openeo` — cloud jobs (token-in)

Login is not the app's job (ADR-0010): the user runs a device-code grant in a terminal once per session and pastes the
access token into the page. The runtime holds it in memory, passes it to the API client, and never exposes it to a
script or to storage. Backend specifics (CDSE collection ids, GTiff results) fill in behind these types.

```ts
interface JobHandle {
  id: string;
  status(): Promise<"queued" | "running" | "finished" | "error" | "canceled">;
  logs(): Promise<string[]>;
  result(): Promise<StacItem>;               // getResultsAsStac(), normalised per ADR-0005
  cancel(): Promise<void>;
}
interface OpenEoApi {
  connect(accessToken?: string): Promise<{ user: string; backend: string }>;  // throws OPONEO_AUTH on 401/403
  collections(): Promise<{ id: string; title: string }[]>;
  submit(graph: ProcessGraph): Promise<JobHandle>;
  job(id: string): JobHandle;                // re-attach to an existing job — never submits
  disconnect(): void;                        // drops the in-memory token
}

/** The openEO batch-job request body, sent verbatim as `POST /jobs`. */
interface ProcessGraph {
  process_graph: Record<
    string,
    { process_id: string; arguments: Record<string, unknown>; result?: boolean }
  >;
  title?: string;
}
```

`connect`'s parameter is optional: with no argument it uses the token the login panel pasted, which is what
keeps the credential out of the script's reach (§6's own rule — a required parameter would force the script to
hold it). Passing a token overrides the session for that run, e.g. a throwaway one pasted into a script.
`submit` posts `{ title, process: { process_graph } }` — the script's flat `process_graph` is nested on the
wire, because CDSE 1.2 answers a flat body with `400 ProcessGraphMissing` — reads the job id from
`OpenEO-Identifier` (body `id`/`job_id` as the fallback), then starts it with `POST /jobs/{id}/results` —
openEO creates and starts in two calls. The backend base is `https://openeo.dataspace.copernicus.eu/openeo/1.2`
(the bare host answers 404 without CORS, which a browser reports as `Failed to fetch`) and the token goes out
as `Bearer oidc/CDSE/<token>` (a bare bearer is 403 on `/me`); both were pinned against live CDSE on
2026-12-09 and are guarded by `tests/openeo.test.ts`.

`job(id)` is the resume half (ADR-0015): it needs the same session token and returns the same
`JobHandle`, so `status()`/`logs()`/`result()`/`cancel()` work on a job submitted from another tab,
another day, or before a reload — without touching `POST /jobs`. A `submit` also emits a structured log
payload the shell stores (`{ kind: "openeo-job", job: { id, title, submittedAt } }`, the same side-channel
`ctx.stac.search` uses for `stac-items`); the job id and title are not secret, the token is. The panel
turns that into a generated script, never an automatic submit: a resume costs CDSE nothing until the user
runs it, and `resumeScript` (the editor's "Load script") reuses the result chain from §6b. Since #80 the
panel also shows the job's last observed status, read by the shell from `GET /jobs/{id}` within CDSE's limits
(ADR-0015's amendment); that read is shell behaviour, not part of this API.

Runtime rules: the token is never written to `localStorage`/`IndexedDB`/the URL; `connect` rejects a token whose `exp`
is in the past before making a request; a 401/403 mid-job raises `CtxError` with `code: "OPONEO_AUTH"` and the UI
prompts for a fresh paste rather than retrying silently.

**Status (M3 slice 1): implemented** in `src/worker/runner/openeo.ts`, against
`https://openeo.dataspace.copernicus.eu`. The token travels main → worker on the `init` / `openEOConnect`
messages (worker-protocol §2), lives in the worker's `accessToken`, and reaches the API client as a bearer
header; a 401/403 clears the session so the next call asks for a fresh paste. `status()` maps CDSE's
transient states (`created`, `posting`) onto the contract's five and throws `INTERNAL` on an unknown one;
`result()` refuses to read before `finished` (`INVALID_INPUT`), prefers the canonical STAC item behind the
results `rel="item"` link, and falls back to the legacy `{ assets, links }` shape — both normalised to
`processed_by: "openeo"` with presigned hrefs untouched. Result bytes have a documented route (§6b).

### 6b. Result bytes — what a script can do with them

`research/cdse-result-bytes.md` settled this against a live job: a presigned S3 result asset answers a plain
`GET` with `Access-Control-Allow-Origin: *`, but a `Range` request preflights into a `404` (Range is not
CORS-safelisted), and the openEO API host serves metadata only. So the two-step chain is the supported one:

```js
const item = await job.result();                                  // presigned hrefs, untouched
const raw = await ctx.raster.load(item, { asset: "openEO_2025-06-03Z.tif" });  // whole file
const win = await ctx.raster.window(raw, { bbox: AOI, size: 512 });            // decode + window
await ctx.map.addLayer("openEO NDVI", { values: win.values, width: win.width, height: win.height },
  { bbox: win.bbox, palette: "ndvi" });
```

- `ctx.raster.window(item, …)` on a result asset is **not** the path: `window()` requires `206` and raises
  `RANGE_UNSUPPORTED` on the blocked preflight instead of silently downloading the whole file (§3).
- The result is a plain GTiff, not a COG, so it cannot go to the deck.gl path: values → PNG layer (§3b).
- "Not a COG" is literal: `save_result("GTiff")` writes a **striped** GeoTIFF, and the tiled-only COG reader
  (`@cogeotiff`) refuses it with *Tiff is not tiled*. `window(bytes)` therefore falls back to geolibre-wasm's
  whole-file `GeoTiffReader` (first use loads the 6.8 MB lib wasm; then it decodes all bands and the window is
  sliced in JS). A tiled non-COG GTiff still takes the COG reader. `tests/raster-plain-geotiff.test.ts` pins
  both branches against fixtures built in-repo, so the chain is proven without CDSE credits.
- A windowed read of results needs the optional thin backend's `/api/fetch` range proxy
  (`docs/thin-backend.md`, ADR-0011). Scripts that must stay backend-free use the whole-file path above.
- The whole-file `load()` goes through the same proxy when one is configured: the CDSE families are exactly the
  hosts the proxy exists for, and CORS-open hosts (the openEO API included) are still fetched directly.
  `tests/raster-asset-url.test.ts` pins both directions.

## 7. Cancellation

```ts
interface Ctx {
  checkCancel(): void;                       // throws CancelError if the run was cancelled
  readonly signal: AbortSignal;              // for libraries that accept one
}
```

- `checkCancel()` is called by the **runtime** before every promise resolves into user code, and must be called
  by scripts inside any loop longer than ~10k iterations or ~50 ms. Documented as a contract, not a suggestion.
- A cancel throws `CtxError` with `code: "CANCELED"`; partial results already committed via `ctx.map` stay on
  the map (a cancelled run shows what it finished).
- Script loops: cooperative, because they run in the worker's own event loop between awaits.
- WASI plugins: **not** cancellable — `_start` is one synchronous call. The runner enforces a wall-clock budget
  by `worker.terminate()` and re-initialising the worker (wasm reload included). A cancelled plugin yields
  `code: -1`, `trap: "terminated"`.

## 8. Sandbox

`fetch`, `XMLHttpRequest`, `WebSocket`, `Worker`, `importScripts` and `eval` are replaced with throwing stubs
inside the `new Function` scope. This is an **ergonomics** boundary that keeps scripts on `ctx` — explicitly
not a security boundary, since `Function` constructor escape is possible. Stated in the UI.

## 9. Errors, memory, `log`

```ts
type CtxErrorCode =
  | "INVALID_INPUT" | "NOT_FOUND" | "NETWORK" | "RANGE_UNSUPPORTED" | "DECODE"
  | "TOOL_FAILED" | "PLUGIN_TRAP" | "OPONEO_AUTH" | "QUOTA" | "CANCELED" | "INTERNAL"
  | "UNSUPPORTED" | "EMPTY_RESULT";   // §10.7: non-allowlist id; silent-success tool

class CtxError extends Error {
  code: CtxErrorCode;
  cause?: unknown;                            // always populated for package errors
  hint?: string;                              // one-line actionable text for the UI
}

interface LogApi {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
  progress(fraction: number, label?: string): void;   // 0..1, throttled to 10 Hz
}
```

Log `data` is normalised before it crosses to the page: `ArrayBuffer`, typed arrays and `DataView` become plain
number arrays, so a logged `Float64Array` arrives as numbers and is never transferred or detached; anything that
still cannot be cloned falls back to JSON text (worker-protocol §2).

**Error normalisation is mandatory at the boundary.** `geolibre-wasm` throws bare strings
(`throw "band 3 out of range (bands=1)"`, `e instanceof Error === false`), as does `browser_wasi_shim`
(`throw "sockets not supported"`). The runner wraps every package call:

```ts
function toCtxError(e: unknown, code: CtxErrorCode): CtxError {
  if (e instanceof CtxError) return e;
  if (e instanceof Error) return new CtxError(e.message, { code, cause: e });
  return new CtxError(String(e), { code, cause: e });   // string throw, unchanged text
}
```

Mapping: range/`200` → `RANGE_UNSUPPORTED`; TIFF parse → `DECODE`; wasm trap → `PLUGIN_TRAP`;
`exitCode !== 0` → `TOOL_FAILED` (with `stdout` attached);
storage refusal → `QUOTA`.

**Memory.** No package exposes a cap (`geolibre-wasm` wasm has no declared maximum; wasm32 ceiling is 4 GiB),
so the runner enforces budgets itself (#70), at two scopes:

- **Per allocation** — `ctx.capabilities.memoryBudget` (default 512 MiB) caps one `RasterHandle`, so a single
  oversized `open` is refused with `CtxError("memory budget exceeded", { code: "QUOTA" })` *before* allocating.
- **Per run, total** — one ledger counts *everything the worker retains*: open `RasterHandle`s, COG bytes a script
  holds, tool output `files`, and the layer payloads handed to the page (`ctx.map.addLayer` transfers them, but the
  tab keeps them while the layer is on the map). **1 GiB is the soft line**: the first crossing logs one
  `warn` (kind `memory`, with the total and the five biggest holders) and the run continues. **1.5 GiB is the hard
  line**: the allocation is refused with `QUOTA` before it happens, naming the biggest holder so a script can
  evict and continue. The run's peak goes into its console as a `memory-peak` log line.

A real heap death (the browser OOM-killing the guest) still reports the #71 message
`worker ran out of memory — history preserved` and the worker is replaced (§10 rule 6). All handles are disposed
at run end; a script may call `handle.dispose()` early.

## 10. Runtime-enforced rules

1. Every `Promise` returned into user code resolves only after `checkCancel()`.
2. Every return value carries `item` (ADR-0005) so the map and the run history can attribute provenance.
3. Every bytes-returning call returns `ArrayBuffer`, never a view.
4. Every package call is wrapped in `toCtxError`; no raw string escapes to the script.
5. Every wasm handle is disposed at run end, cancelled or not.
6. The worker is replaced (not reused) after a plugin trap, an OOM, or a `terminate()`.
7. `ctx.run.tool` rejects an id that is not in the catalogue with `UNSUPPORTED` (#76), and the runner injects an
   explicit `--output=/work/<id><ext>` (extension from the manifest) when the caller omitted it, then throws
   `EMPTY_RESULT` if the harvest still yields no file — the silent-success mode of the raw runner is not reachable
   from scripts.

## 11. Open questions deferred to #11

Resolved in `docs/worker-protocol.md` (the source of truth for these items; this section only points there):

- Exact worker message protocol (request ids, streaming progress frames, backpressure) → `docs/worker-protocol.md` §2 (message union in `src/worker/protocol.ts`; serial runs, 10 Hz progress, no extra streaming frames; transferability rules).
- Whether `ctx.map` mutations are batched per tick or applied immediately → `docs/worker-protocol.md` §2 (not batched; each `addLayer` emits its `layer` message immediately).
- Type-generation pipeline for `ctx.d.ts` (hand-maintained vs emitted from these declarations) → `docs/worker-protocol.md` §4 (hand-maintained at `src/editor/ctx.d.ts`, injected into Monaco via `addExtraLib`, guarded by a drift test).
