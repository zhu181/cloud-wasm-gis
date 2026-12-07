# geolibre-wasm 1.9.0 — API as shipped (`npm pack`, unpacked 31,020 KB)

Source of truth: the tarball's `geolibre_wasm.d.ts` (910 lines), `tools.d.ts` (151), `tools.mjs`
(1524), README.md (231). Signatures verbatim; paths relative to `node_modules/geolibre-wasm/`.

## Verified signatures

### Two packages, two wasm binaries

`package.json`: `exports` `.` → `./geolibre_wasm.js` (+ `.d.ts`), `./tools` → `./tools.mjs` (+ `.d.ts`);
`main: "geolibre_wasm.js"`, `type: "module"`, no `module` field.

| file | bytes | gzip | role |
|---|---|---|---|
| `geolibre_wasm_bg.wasm` | 6,816,770 (6.5 MiB) | 2,101,451 | wasm-bindgen library (`.`) |
| `geolibre-cli.wasm` | 23,897,618 (22.8 MiB) | 7,944,111 | WASI CLI used by `./tools` |

`tools.mjs:13` also imports the library (`import initGeoLibre, { CogBuilder, CogStream, GeoTiffReader, ... } from "./geolibre_wasm.js"`),
so importing `geolibre-wasm/tools` pulls **both** wasm files (~29.4 MiB raw, ~10 MiB gz).

### 1. Loading / instantiation

`geolibre_wasm.d.ts:910`, `:900`, `:723`
```ts
export default function __wbg_init(module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;
export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;
```
`InitOutput.memory: WebAssembly.Memory` (`:726`). With no argument the loader uses
`new URL('geolibre_wasm_bg.wasm', import.meta.url)` then `fetch(...)` (`geolibre_wasm.js:3442-3447`).

`tools.d.ts:114` — `export function initTools(source?: URL | Response | BufferSource | string): Promise<WebAssembly.Module>;`
`tools.mjs:104-112`: default `new URL("./geolibre-cli.wasm", import.meta.url)` → `compileStreaming(fetch(source))`;
bytes → `WebAssembly.compile`; Response → `compileStreaming`. The `WebAssembly.Module` is cached (`_module`).

No top-level await in either `.js`/`.mjs` (grep: zero) → safe to `import()` in a worker; `await init()` yourself.

Vite (README:218-222): `optimizeDeps.exclude: ['geolibre-wasm']` to keep the `new URL(..., import.meta.url)`;
for a static build pass the asset explicitly — `import wasmUrl from 'geolibre-wasm/geolibre_wasm_bg.wasm?url';
await init({module_or_path: wasmUrl})`, `initTools(cliWasmUrl)`. Verified in Node with a `Response`: memory
after init = 3,997,696 B.

### 2. Raster reading (whole file in memory)

`geolibre_wasm.d.ts:193-297`
```ts
export class GeoTiffReader {
    constructor(data: Uint8Array | number[]);
    readonly width: number; readonly height: number; readonly bands: number;
    readonly epsg: number | undefined; readonly nodata: number | undefined;
    readonly bits_per_sample: number; readonly sample_format: string;
    readonly compression: string; readonly is_bigtiff: boolean; readonly proj_string: string | undefined;
    read_band_f64(band: number): Float64Array;   // any on-disk type -> f64, row-major, width*height
    read_band_f32(band: number): Float32Array;   // native siblings, same shape:
    read_band_u8|u16|u32|i8|i16|i32(band: number): <native typed array>
    read_band_bytes(band: number): Uint8Array;   // raw, not converted to native
    read_all_f64(): Float64Array;                // interleaved per pixel
    geo_transform(): Float64Array;               // [x_origin, px_w, row_rot, y_origin, col_rot, px_h]
    bounding_box/bounds_lonlat/center/center_lonlat(): Float64Array;
    value_transform(): Float64Array;             // [scale, offset]; empty if none
    info_json(): string;  stats_json(): string;  free(): void;  [Symbol.dispose](): void;
}
```
**No windowed/partial read**, no pixel iterator: it parses the whole byte array you pass in. Also exported:
`geotiff_info(data): string` (`:590`, header-only, `{"ok":true,"width","height","bands","epsg"|null,"nodata"|null,
"bits_per_sample","sample_format","compression","tiled","bigtiff"}`), `geotiff_read_band_f64(data, band)` (`:596`),
`geotiff_stats(data): string` (`:602`).

Verified round-trip: `CogBuilder(4,3,1)` + `set_epsg(32633)` + `set_origin(500000,4000000,10)` + `set_nodata(-9999)`
→ `write_f64` = 481 bytes; reader back gives `4 3 1 32633 -9999 64 ieeefloat Deflate`, `geo_transform()` =
`[500000,10,0,4000000,0,-10]`, `read_band_f64(0)` length 12.

### 2b. COG without downloading it whole — `CogStream` (does no network I/O)

`geolibre_wasm.d.ts:107-192`
```ts
export class CogStream {
    constructor(header_bytes: Uint8Array | number[]);                       // front-of-file prefix
    levels_json(): string;   // [{level,width,height,tile_width,tile_height,tiles_x,tiles_y,bands,bits_per_sample,sample_format,compression}]
    tiles_for_window(level: number, x: number, y: number, w: number, h: number): string; // [{col,row,offset,length}]
    tile_range(level: number, col: number, row: number): Float64Array;      // [offset, length]
    decode_tile_f64(level: number, tile_bytes: Uint8Array | number[]): Float64Array; // pixel-interleaved tile_w*tile_h*bands; edge tiles full-size, clip in JS
    geo_transform/bounding_box/bounds_lonlat/center/center_lonlat(): Float64Array;
    bbox_to_dataset_crs(bbox_epsg: number, bbox: Float64Array | number[]): Float64Array;
    points_to_dataset_crs(src_epsg, xy: Float64Array | number[]): Float64Array;
    points_from_dataset_crs(dst_epsg, xy: Float64Array | number[]): Float64Array;
    readonly epsg: number | undefined; readonly nodata: number | undefined;
    readonly num_levels: number; readonly has_projection_string: boolean;
}
```
Doc comment gives the loop: fetch a prefix → `new CogStream(prefix)` → a `"need more header bytes"` throw means
refetch larger → `tiles_for_window` → range-fetch each tile → `decode_tile_f64`. Reference impl is private,
`tools.mjs:723-745` (`openCogStream`: start 256 KiB, double, cap 8 MiB, retry only on
`/need more header bytes|failed to fill whole buffer/i`).

Encoder `CogBuilder` (`:11-105`): `constructor(width,height,bands)`; `set_epsg|set_proj_string|set_geo_transform|
set_origin|set_nodata|set_tile_size|set_compression|set_bigtiff|set_overview_levels`; then
`write_u8|u16|i16|u32|i32|i8|f32|f64(data)` → `Uint8Array`.

### 3. COG fetching (HTTP range)

The library does **zero** network I/O. Range fetching exists only as private functions in `tools.mjs`
(`fetchRange`, `makeSourceReader`), surfaced through three exported helpers (`tools.d.ts:136`, `:150`, `:158`):
```ts
export function extractCogSubset(source: string | Uint8Array | ArrayBuffer, opts: ExtractCogSubsetOptions): Promise<Uint8Array>;
export function extractWmsSubset(url: string, opts: ExtractWmsSubsetOptions): Promise<Uint8Array>;
export function extractXyzTileSubset(url: string, opts: ExtractXyzTileSubsetOptions): Promise<Uint8Array>;
```
`ExtractCogSubsetOptions` (`tools.d.ts:27-47`): `bbox`, `bboxCrs`, `level?`, `resolution?`, `outputCrs?`, `nodata?`,
`fetchOptions?: RequestInit`, `initialHeaderBytes?` (262144), `maxHeaderBytes?` (8388608). It returns a **GeoTIFF
(COG) blob**, not band arrays. Range logic (`tools.mjs:665-687`): `headers.set("Range", "bytes=" + offset + "-" + end)`,
hard-failing with `"server must support HTTP range requests (expected 206, got <status>)"` on non-206.

### 4. Async vs sync, error shape

- `.` export: only the default init and `initSync` are async. Every `GeoTiffReader` / `CogStream` / `CogBuilder` /
  `geotiff_*` call is **synchronous and blocking** — worker-only, never the UI thread.
- `./tools`: all Promise-returning. `runTool` instantiates a fresh WASI instance per call (`tools.mjs:199`).
- **Errors are thrown as raw JS strings, not `Error` objects.** Verified: `read_band_f64(3)` on a 1-band file →
  `typeof e === "string"`, `e instanceof Error === false`, text `"band 3 out of range (bands=1)"`;
  `new GeoTiffReader(Uint8Array[1,2,3,4])` → `"decode: Invalid TIFF file: Unknown byte order marker: [01, 02]"`;
  `new CogStream(<8 bytes>)` → `"header: I/O error: need more header bytes at offset 8"`. Never rely on `.message`.
- `geotiff_info` does **not** throw on bad bytes: returns `{"ok":false,"error":"decode: Invalid TIFF file: ..."}`
  (`:585-589`); same `{"ok":false,...}` convention for `geotiff_stats`.
- `runTool`: non-zero exit is **not** an exception — check `ToolResult.exitCode` and `stdout` (stdout+stderr merged).
  A guest trap becomes `new Error(describeTrap(...), {cause: e})` → `"<tool> crashed: <msg>"` + last 12 stderr lines
  (`tools.mjs:170-186`); bad JS-side args throw real `Error`s (`"opts.bbox must be [minX,minY,maxX,maxY]"`).

### 5. `./tools` — invocation shape

Enumerated from the WASI binary itself (`exec(["list"])`, `exec(["manifests"])`). Measured on 1.9.0: **1066 tools**,
ids like `abs, accumulation_curvature, adaptive_filter, add_field, aggregate_points, raster_calculator, slope, ...`.
```ts
export interface ToolResult { exitCode: number; stdout: string[]; files: Record<string, Uint8Array>; }
export interface RunToolOptions {   // args = CLI argv; input = file name -> bytes, or http(s) URL (whole-file fetch)
  args?: string[];
  input?: Record<string, Uint8Array | ArrayBuffer | string>;
}
export function runTool(tool: string, opts?: RunToolOptions): Promise<ToolResult>;
export function listTools(): Promise<string[]>;
export function listManifests(): Promise<ToolManifest[]>;  // {id, display_name, summary, params, taxonomy?, ...}
```
Invocation = **tool id + CLI-style argv + an in-memory `/work` dir**, not a JS function:
```js
const { exitCode, stdout, files } = await runTool("slope", {
  args: ["--input=/work/dem.tif", "--output=/work/slope.tif", "--units=degrees"],
  input: { "dem.tif": demBytes },   // files["slope.tif"] = Uint8Array
});
```
Five ids are intercepted in JS before WASI (`tools.mjs:262-268`): `extract_cog_subset`, `extract_wms_subset`,
`extract_xyz_tile_subset`, `pmtiles_extract`, `download_osm_vector`; the rest run as the WASI guest over
`PreopenDirectory("/work", ...)`, outputs being any new file under `/work` recursed (`"tiles/15/4779/16383.png"`).
For NDVI, the `raster_calculator` manifest example is `expression: "('nir' - 'red') / ('nir' + 'red')"`,
`inputs: ["nir.tif","red.tif"]`, `output: "ndvi.tif"` — NDVI is a tool call, not JS math.

### 6. Memory

- `geolibre_wasm_bg.wasm`: min 61 pages (4.0 MiB), **no max**; `geolibre-cli.wasm`: min 105 pages (7.0 MiB), **no max**
  → the ceiling is wasm32's 4 GiB. Only documented statement (README:226-227): "Bounded by WebAssembly's ~4 GiB
  memory and single-threaded execution; use a server-side path for very large data."
- No cap exposed: no `setMemoryLimit`, no `maximum` option, nothing in `InitInput`; `InitOutput.memory` is a plain
  growable `WebAssembly.Memory` (verified `memory.grow` exists).
- `runTool` builds a new instance per call, so each heap starts fresh; `GeoTiffReader` keeps the **entire** TIFF in
  wasm memory → peak ≈ file size + `w*h*bands*8` + output COG.

## Not found

- No NDVI/band-math JS function; no `raster_calculator` equivalent in the `.` library API.
- No exported HTTP range helper for `CogStream` — range fetching is private, reachable only via `extractCogSubset`
  (returns a COG blob, not arrays). No windowed read on `GeoTiffReader`.
- No abort/cancel/progress surface on `runTool` or `extract*` (no `AbortSignal`; `fetchOptions` only).
- No memory cap / memory-growth control, no `SharedArrayBuffer`, no threads, no COOP/COEP need.
- Raster outputs are always GeoTIFF bytes; nothing converts a COG to `Float64Array` except `GeoTiffReader`.
- No `.d.mts`, no UMD/IIFE build, no `engines`; WASI stdout and stderr share one capture array (`ToolResult.stdout`).

## What the app must write itself

1. **Range fetch**: `fetch(url, {headers: {Range: "bytes=a-b"}})` + assert `status === 206` (+ retry); nothing exported
   does this for `CogStream`. Then a **header probe loop**: 256 KiB prefix, `new CogStream(prefix)`, and on the **string**
   error `/need more header bytes|failed to fill whole buffer/` double the prefix up to 8 MiB.
2. **Bbox → pixel window**: `bbox_to_dataset_crs` + `geo_transform()` + `levels_json()` math, plus overview selection
   from `resolution`/`level`; then the **tile mosaic**: iterate `JSON.parse(tiles_for_window(...))`, fetch each
   `[offset,length]`, `decode_tile_f64`, copy with edge clipping (border tiles are full-size).
3. **Band math** (NDVI): JS over the `Float64Array`s you already hold — your own `0/0`, nodata and clipping guards —
   then `CogBuilder` (`set_epsg`/`set_geo_transform` copied from `CogStream`) to re-encode, or ship `Float32Array`
   straight to the map and skip COG encoding.
4. **Error normalisation**: `catch (e) { throw e instanceof Error ? e : new Error(String(e)) }` — otherwise
   `throw "band 3 out of range"` escapes as a string across the `ctx` boundary.
5. **Asset hosting**: two wasm files (~29.4 MiB raw / ~10 MiB gz) as static assets, passed by explicit URL into
   `init({module_or_path})` / `initTools(url)` instead of relying on `import.meta.url` rewriting in a static build.
6. **Lifecycle**: `await init()` + `await initTools()` once per worker; `free()` / `Symbol.dispose` each
   `GeoTiffReader`/`CogStream` per request — wasm handles are never GC'd.
