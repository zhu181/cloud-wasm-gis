# COG bytes (held in the worker) → a rendered layer

Scope: static site, no backend, no keys, no COOP/COEP (no `crossOriginIsolated`, no `SharedArrayBuffer`),
resident worker holds COG bytes, MapLibre GL JS is the map. Question: how do those bytes become a layer,
and which of (a) blob URL / (b) MapLibre custom protocol / (c) OPFS is least risky.

## Verdict

**The deciding fact: deck.gl's COG layer accepts the bytes directly, so none of a/b/c is needed for the
main path.** `COGLayerProps.source: GeoTIFF | string | URL | ArrayBuffer` — an opened `GeoTIFF` (from
`GeoTIFF.fromArrayBuffer`) or a bare `ArrayBuffer` is a first-class input; only `Uint8Array` is *not*.
The layer opens/reads the COG itself, decodes tiles, and reprojects on the GPU, so a UTM Sentinel-2 strip
needs no tile pyramid, no Web-Mercator rewrite, and no HTTP at all.

Ranked recommendation:

1. **Transfer the COG `ArrayBuffer` to the main thread → `COGLayer`** (`@developmentseed/deck.gl-geotiff`,
   mounted through `MapboxOverlay`). Cheapest correct path: no blob URL, no protocol, no OPFS, no CORS
   re-fetch. Cost: one copy out of the worker (transfer would neuter the worker's cache) and the whole COG
   resident on the main thread. Caveat: `ctx.fetchCOG` currently returns `Uint8Array`; pass `.buffer`
   (whole-buffer) or copy, never the view.
2. **NDVI result → RGBA PNG via `OffscreenCanvas.convertToBlob()` → blob URL → MapLibre `image` source**
   (four `coordinates`). No range requests involved, so this is the robust display path for computed
   results; use a `canvas` source (transferred `OffscreenCanvas`) if you want zero blob/disk churn.
3. **Among a/b/c specifically for shuttling worker-held bytes: (c) OPFS > (a) blob URL > (b) protocol.**
   OPFS is the only one whose byte-range reads do not depend on any browser's `Range`-over-`blob:`
   behaviour — `file.slice(off, off+len).arrayBuffer()` *is* a `Source.fetch`, and the same `File` also
   yields a blob URL for whole-file consumers. (a) is fine whole-file, risky for ranges. (b) is not
   viable without an in-worker reprojection step.

So: **do not build a MapLibre COG protocol for M1.** Use `ArrayBuffer` → `COGLayer` for the COG, PNG →
`image` source for NDVI output, and keep OPFS as the fallback if main-thread memory or repeated
worker→main copies become the problem.

## Evidence

Installed and read (scratch dir `C:/Users/Leo/cogprobe`, 2026-12-07):

| package | version | note |
|---|---|---|
| `maplibre-gl` | 6.21.0 | `addProtocol` still present |
| `deck.gl`, `@deck.gl/geo-layers`, `@deck.gl/mapbox` | 9.4.2 | **no COGLayer in geo-layers** |
| `@developmentseed/deck.gl-geotiff` | 0.10.0 | COGLayer/COGSource (the real package) |
| `@developmentseed/deck.gl-raster` | 0.10.0 | RasterLayer/RasterTileLayer, render pipelines |
| `@developmentseed/geotiff` | 0.10.0 | `GeoTIFF.open`, `DecoderPool` |
| `@developmentseed/range-reader` | 0.10.0 | HTTP Range client + byte cache |
| `@cogeotiff/core` | 9.5.0 | TIFF parsing (`Source` interface) |
| `geotiff` (geotiff.js) | 3.0.5 | reader + writer |

The package named in the brief, `@geoarrow/deck.gl-geotiff`, is an npm 404 — the maintained one is
`@developmentseed/deck.gl-geotiff` (repo `developmentseed/deck.gl-raster`). `@deck.gl/geo-layers@9.4.2`
ships no COG/GeoTIFF layer at all.

**COG layer input** — `node_modules/@developmentseed/deck.gl-geotiff/dist/cog-source.d.ts`:

```ts
export type COGInput = GeoTIFF | string | URL | ArrayBuffer;   // no Uint8Array
class COGSource extends RasterSource { readonly geotiff: GeoTIFF; static open(input: COGInput, options?: COGSourceOptions): Promise<COGSource>; }
```

`COGLayerProps.source: COGSource | COGInput` (`dist/cog-layer.d.ts`), plus `pool?: DecoderPool` and
`onSourceLoad`. Its JSDoc: "an opened COGSource, or … a URL, an ArrayBuffer containing the COG data, an
opened GeoTIFF … Keep the same object across renders."

`dist/geotiff/geotiff.js` routing: string/URL → `GeoTIFF.fromUrl(url)`; `input instanceof ArrayBuffer` →
`GeoTIFF.fromArrayBuffer(input)`; else returned unchanged — so a `Uint8Array` *view* silently falls
through as if it were a `GeoTIFF` and fails late, inside tile decoding.

**The byte-source hook (the whole ballgame)** — `node_modules/@cogeotiff/core/build/source.d.ts`:

```ts
interface Source { url: URL; metadata?: { size?: number };
  fetch(offset: number, length?: number, options?: { signal?: AbortSignal }): Promise<ArrayBuffer>; close?(): Promise<void>; }
```

and `@developmentseed/geotiff/dist/geotiff.d.ts`:
`static open(options: { dataSource: Pick<Source,"fetch">; headerSource: Source; signal?; debug? }): Promise<GeoTIFF>`.
Any object with `fetch(offset, length)` is a legal data source — which is how a worker-held cache could feed
the renderer with no blob/OPFS/protocol at all (option 4 in "Unknowns", not needed for M1).

**MapLibre protocol API** — `maplibre-gl/dist/maplibre-gl.d.ts`:

```ts
type AddProtocolResponseData = ArrayBuffer | ImageBitmap | HTMLImageElement | string | object;
type AddProtocolAction = (requestParameters: RequestParameters, abortController: AbortController)
  => Promise<GetResourceResponse<AddProtocolResponseData>>;   // GetResourceResponse<T> = ExpiryData & { data: T }
export declare function addProtocol(customProtocol: string, loadFn: AddProtocolAction): void;
```

`RequestParameters.type` is `"string" | "json" | "arrayBuffer" | "image"`. The API is alive in 6.21.0 and
the documented COG example pattern is `{ data: await createImageBitmap(canvas) }`. Worker-side
registration (`WorkerGlobalScopeInterface.addProtocol`) exists because tile loading runs in MapLibre's own
workers; a main-thread-only registration is not guaranteed to be visible to them.

**Source specs** — `@maplibre/maplibre-gl-style-spec/dist/index.d.ts`:
`RasterSourceSpecification` takes `url?` (TileJSON) and/or `tiles?: string[]` **templates only**
(`{z}/{x}/{y}`, `{quadkey}`, `{bbox-epsg-3857}`, `{ratio}`) plus `tileSize`, `bounds`, `minzoom`, `maxzoom`.
`ImageSourceSpecification = { "type": "image"; "url"?: string; "coordinates": [[lng,lat]×4] }` — "a source
created without a url starts empty and renders nothing until an image is set at runtime", which is the
`updateImage()` path. `CanvasSourceSpecification.canvas?: string | HTMLCanvasElement` — **`OffscreenCanvas`
is not accepted**; you must transfer control of a real `<canvas>` to the worker.

**Decoding pool** — `@developmentseed/geotiff/dist/pool/pool.d.ts`: with no `createWorker`, "decoding runs
on the main thread". `COGLayer` defaults `pool: this.props.pool ?? defaultDecoderPool()`
(`dist/cog-layer.js:83`), and `defaultDecoderPool()` does
`new Worker(new URL("./worker.js", import.meta.url), { type: "module" })` (`dist/pool/pool.js:100`) — a
dependency-internal `import.meta.url` worker, which is exactly the shape bundlers mangle. Its docs say to
create it lazily for that reason. Nothing here needs `SharedArrayBuffer`; the pool uses transferables only,
so the no-COOP/COEP constraint costs nothing.

**Range machinery you inherit** — `@developmentseed/range-reader/dist/stream.js:149-183`: a `200` reply to a
`Range` request is tolerated only when the body is `≤ maxRequestBytes` (default 1 MiB = `DEFAULT_MAX_REQUEST_BYTES`),
otherwise it fails with `Range request to <url> answered 200 with <n> bytes`. It records `etag`/`last-modified`
as a validator and honours `content-range`. So any path that hands a URL to this stack must genuinely support
byte ranges; a path that hands bytes (`ArrayBuffer`/`File`) bypasses it entirely.

**Projection** — `@developmentseed/proj/dist/registry.js`: `epsgResolver` answers 4326/4269/3857/UTM from
`proj4.defs('EPSG:n')` with no network call (verified in the scratch install: `proj4.defs('EPSG:32633')` and
`'EPSG:32650'` are both defined). Sentinel-2 UTM COGs therefore render through `COGLayer` offline; nothing
fetches `epsg.io`.

## Path-by-path feasibility

### (a) blob URL — works, but only when the consumer wants the whole file

`URL.createObjectURL(new Blob([bytes]))` is same-origin and CORS-free, so MapLibre/`GeoTIFF.fromUrl` can read
it. Range requests against `blob:` URLs *are* implemented — MDN's `Range` page documents `fetch(blobUrl, {Range:
"bytes=7-11"})` returning the slice — and Chromium's intent is "valid ranges continue to produce 206 Partial
Content; invalid `Range` requests surface as a network error / Fetch `TypeError`". The whatwg/fetch thread
(#1070) is more precise and more alarming: Chromium supports **a single range only** and fails multi-range
requests, and no participant confirmed WebKit/Gecko parity. `@developmentseed`'s reader issues multi-range
requests when coalescing gaps, so blob-URL ranges are a one-engine guarantee, not a platform guarantee.

Failure modes:
- **MapLibre raster source cannot take a blob URL meaningfully.** `tiles` are URL *templates*; `tiles:[blobUrl]`
  makes every tile fetch the identical URL and paint the whole image per tile. A blob URL must go to an
  `image` source (a PNG) — not to a `raster` source with a COG.
- **Range-dependent readers on Firefox/Safari**: unverified multi-range support → the `answered 200` failure
  above, or a `200` short-read that `COGLayer` treats as corrupt tiles.
- **Copy cost**: `postMessage` of the COG `ArrayBuffer` is a transfer (worker loses it) or a copy (2× peak).
  A Sentinel-2 10 m band at 10980² is 240 MB decoded-uint16-ish in memory before textures; a second copy on
  the main thread is a real OOM risk on a laptop.
- Blob URLs must be revoked, and each emitted NDVI would leak one until then.

Verdict for (a): keep it, but narrow it to the **image/whole-buffer** consumer (`image` source PNG,
`COGLayer` `ArrayBuffer`). Do not rely on blob-URL range reads as the COG transport.

### (b) MapLibre custom protocol (`maplibregl.addProtocol('cog', …)`) — highest risk, needs a reprojection step

The API is fine (`AddProtocolAction` above, still exported in 6.21.0). The problem is what a MapLibre raster
source demands: an XYZ tile pyramid in Web Mercator. The reference implementation
(`geomatico/maplibre-cog-protocol`) states it plainly: "COGs must be in EPSG:3857 … This library does not
reproject; reading a COG in any other projection throws an error." Sentinel-2 L2A is EPSG:326xx/327xx, so this
path means implementing mercator reprojection, an overview/tile selection policy, and a tile byte cache — i.e.
re-implementing what `COGLayer`'s GPU mesh already does, in the place where it is hardest to debug.

Failure modes:
- Tiles are requested from MapLibre's own workers; the protocol callback must be registered there too, and it
  can only return `ArrayBuffer`/`ImageBitmap`/`HTMLImageElement` — so the worker would have to decode and
  encode PNG per tile, in addition to reprojecting.
- The returned promise is per tile with MapLibre's own cancellation; a worker round-trip per tile needs its own
  request-id/cancel plumbing (deck.gl instead needs *one* buffer or one `fetch` hook).
- The protocol sees the tile URL, not the COG, so the worker cache must be keyed by `z/x/y` — a cache design
  you must invent for a file that has no tile offsets.

Verdict for (b): reject for M1. It only pays off if the site must render arbitrary third-party COG URLs whose
CORS headers are hostile to `range` requests — a different problem from this one.

### (c) OPFS — the safest general-purpose byte handoff, unnecessary for M1

Worker (and only a worker, for the sync handle) writes with
`(await navigator.storage.getDirectory()).getFileHandle(name,{create:true}).createSyncAccessHandle()`, or the
async `createWritable()` path where the sync handle is unavailable. Main thread reads
`await handle.getFile()` → `File` → either
`URL.createObjectURL(file)` (whole file, for an `image` source or a `GeoTIFF.fromUrl`) or
`file.slice(off, off+len).arrayBuffer()` for arbitrary byte ranges. That `slice()`-based reader is the point:
it is a `Source.fetch` with **no dependence on blob-URL `Range` support and no dependence on the network
stack**, and `slice()` is cheap (a view on the file, not a copy).

Failure modes:
- Ordering: the main thread can only read once the write handle is closed/flushed; a `createWritable` stream
  that is still open yields a truncated `File`.
- Quota/eviction: OPFS is subject to storage pressure unless `navigator.storage.persist()` is granted; a
  200 MB COG in a scratch browser profile can vanish or be refused.
- Extra disk traffic: write 100 MB + read tiles back, versus one `postMessage` of an `ArrayBuffer`.
- Safari/Firefox: OPFS is available (Safari 15.2+, Firefox 111+) but `createSyncAccessHandle` is
  worker-only, so all writing must live in the resident worker and the main thread must be restricted to
  `getFile()`.

Verdict for (c): reasonable as the *fallback* transport (and it is the least risky of the three named paths),
but it buys nothing for M1, where the COG already exists as an `ArrayBuffer` one `postMessage` away.

## NDVI output format

Cheapest working display format: **RGBA PNG**.

- `OffscreenCanvas` in the worker → `putImageData` (or `WebGL2`/`2d` with a colour ramp) →
  `await canvas.convertToBlob({ type: "image/png" })` → `ArrayBuffer` back to the main thread →
  `URL.createObjectURL(blob)` → MapLibre `image` source with `coordinates`, or `map.getSource(id).updateImage({url})`.
  Nothing has to support ranges, nothing has to be a COG, and MapLibre warps the quad itself.
- Precondition: resample to a **lon/lat grid** first. `image`/`canvas` sources place an axis-aligned quad in
  lon/lat; a UTM AOI is slightly rotated and sheared on the sphere, so pinning the UTM raster's corners
  injects skew that grows with AOI size. For a preview (say 512–1024 px) the nearest-neighbour UTM→4326
  resample in the worker is a few milliseconds and removes the geometry problem entirely.
- `canvas` source variant: `document.createElement('canvas')` + `transferControlToOffscreen()` → post to the
  worker → worker paints → MapLibre reads that `HTMLCanvasElement` every frame (`canvas?: string |
  HTMLCanvasElement`; `OffscreenCanvas` is *not* accepted). Zero blob, zero disk, but the canvas lives on the
  main thread and must be kept sized to the map or set `animate:false` when static.
- If the result must also be a file, `geotiff.js` can write: `writeArrayBuffer(values, metadata)` /
  `writeGeotiff(data, metadata)` in `geotiff/dist-module/geotiffwriter.d.ts`. Its metadata keys do include
  `TileWidth`/`TileOffsets`, but the writer contains **no tile-offset or SubIFD/overview logic**, so what it
  emits is a single-IFD strip TIFF — not a COG. It is fine as a download, and `@cogeotiff/core` does read
  strips, but it has no overviews, so it is a bad render source. Do not design the display path around
  "NDVI out as a COG" until a writer that produces tiles+overviews is verified (a WASM COG builder, or
  `ctb`-style tiling written by hand).
- Keep the typed array (`Float32Array` NDVI, or `Int16` scaled) only if you need the numbers for statistics or
  a colormap UI; ship PNG for the pixels.

## Unknowns needing a spike

1. **`Uint8Array` at the boundary.** `ctx.fetchCOG` returns `Uint8Array`; `COGInput` needs `ArrayBuffer`.
   Confirm the safe conversion (`bytes.buffer` only when `byteOffset === 0 && byteLength === buffer.byteLength`,
   else `bytes.slice().buffer`) and whether the transfer detaches the worker's cached copy. Cheap to test, and
   it silently corrupts rendering if skipped.
2. **`defaultDecoderPool()` under Vite+/GitHub Pages.** A `new Worker(new URL("./worker.js", import.meta.url))`
   *inside* `@developmentseed/geotiff`'s dist may not be rewritten by the bundler; if it fails, tiles fail to
   decode or decode only after every worker errors. Mitigation to test: `pool: new DecoderPool()` (main-thread
   decode) or a custom `createWorker` from `@developmentseed/geotiff/pool/worker?worker`.
3. **Blob-URL `Range` on Firefox/Safari.** Needed only if a blob URL is ever handed to a range-based reader
   (e.g. `GeoTIFF.fromUrl(blobUrl)` for a large COG). Spike: fetch a >1 MiB blob with a multi-range `Range`
   header in each engine and record status + `content-range`; expect Chromium 206 (single range only) and
   unknown elsewhere.
4. **Worker-backed `Source` instead of shipping bytes** (the option that avoids every copy): main thread
   `GeoTIFF.open({ dataSource: { fetch(off, len) => rpc(worker, off, len) }, headerSource: … })` with a small
   main-thread cache. The `Source` interface above proves it type-checks; the open question is latency and
   whether `RangeReader`'s coalescing (max 1 MiB per request) interacts badly with a postMessage RPC.
5. **Memory of the `ArrayBuffer` path.** Whole-COG-on-main-thread plus decoded tiles for a 10980² uint16 band.
   Spike with a real Element84 Sentinel-2 B04/B08 asset and record `performance.memory` / tab RSS.
6. **Whether a strip TIFF written by `writeArrayBuffer` renders in `COGLayer`** (one "tile" = whole image, no
   overviews). Relevant only if NDVI is ever emitted as a GeoTIFF instead of a PNG.
7. **Signed-URL expiry vs a resident worker's cache.** A COG cached in the worker outlives the signed URL, so
   any late range fetch needs re-signing. Untested against Element84; the repo's
   `research/tech-facts-verification.md` documents 15–45 min SAS lifetimes for Planetary Computer.

## Spike results (#10, 2026-12-08)

Throwaway spike at `spike/byte-to-layer/` (`index.html` + `main.ts` + `cog-worker.ts`, reachable at
`/cloud-wasm-gis/spike/byte-to-layer/index.html?cog=SCL|B01` under `pnpm dev`). It implements ranked
recommendation 1 verbatim: a worker fetches the STAC item from Element84 Earth Search v1, fetches the
COG asset to an `ArrayBuffer`, and **transfers** the buffer to the main thread (structured clone transfer,
no SharedArrayBuffer); the main thread does `COGSource.open(buffer)` and mounts a `COGLayer` through
`MapboxOverlay` on a MapLibre map. A custom `DecoderPool({ createWorker: () => new DecoderWorker() })`
from `@developmentseed/geotiff/pool/worker?worker` supplies the tile-decode pool (unknown 2 partially
resolved: the custom worker import works under Vite+/GitHub Pages static hosting; the dependency's
default pool was left untested). A small `LinearRescale` render pipeline stretches the band for
visibility. Screenshots confirm the UTM Sentinel-2 quad renders at the correct georeferenced bounds
against the OSM basemap.

Evidence: `spike/byte-to-layer/evidence/render-scl.png`, `spike/byte-to-layer/evidence/render-b01.png`,
raw timings in `spike/byte-to-layer/evidence/timings.json` (Playwright, headless Chromium, corporate
network — treat absolute network times as pessimistic; TTFB-dominated S3 reads ranged 5–98 s).

### Cost table (worker start → first rendered frame, dev server, Chromium headless)

| asset | size | item fetch | COG fetch (worker) | transfer to main | COGSource.open | first render (total) |
|---|---|---|---|---|---|---|
| SCL.tif (uint8, 10.24 m) | 144.9 KiB | 1.49 s | 10.1 s | 0.14 s | 0.57 s | 12.9 s |
| B01.tif (uint16, 60 m) | 2.15 MiB | 1.07 s | 98.1 s | 0.14 s | 0.55 s | 100.4 s |

Transfer and `COGSource.open` are size-independent constants (~0.14 s postMessage latency, ~0.55 s
header decode) — the whole cost is the network fetch, which is TTFB-dominated and will be far smaller on
a normal connection. `performance.memory` showed no measurable heap growth for either asset (page heap
~25 MiB flat before/after; the transferred buffer and decoded tiles stay below Chrome's bucket
granularity — full-band 10980² memory remains unknown, see unknown 5).

### Bundle bytes (Vite production build of the spike import graph, minified)

| | raw | gzip |
|---|---|---|
| all JS + CSS + lerc-wasm | 2.60 MB | 0.72 MB |
| of which lerc-wasm | 115 KiB | 32.7 KiB |
| maplibre-gl css alone | 71 KiB | 10.3 KiB |

Dependencies added: `maplibre-gl`, `deck.gl` (via `@deck.gl/mapbox`), `@developmentseed/deck.gl-geotiff`,
`@developmentseed/geotiff`, `@developmentseed/deck.gl-raster`. No `geolibre-wasm` needed on this path
(its ~30 MiB wasm stays out of the bundle).

Unknown 1 (`Uint8Array` boundary) is still open — the spike worker fetches a fresh `ArrayBuffer`
directly and never round-trips a `ctx.fetchCOG` view.
