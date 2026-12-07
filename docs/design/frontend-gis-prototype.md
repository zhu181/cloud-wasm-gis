# Frontend GIS Prototype — Technical Design

| Item | Value |
| --- | --- |
| Document status | Design final (ready to enter implementation) |
| Positioning | Technical feasibility prototype (not a productized app) |
| Core constraints | Zero self-hosted backend, zero API key, single page with no reload |
| Stack | React + TypeScript + Vite+ (`vp`) + MapLibre GL JS + geolibre-wasm + openEO JS Client |
| Generated | 2026-12-07 |

---

## 1. Positioning and boundary

### 1.1 Prototype proposition

Prove that one end-to-end chain runs entirely **in the browser**:

```
STAC search -> direct COG access -> local WASM analysis -> render results back
                    └-> custom WASM plugin analysis
                    └-> openEO cloud analysis -> results back into the map
```

### 1.2 Precise definition of "pure frontend"

| Allowed | Not allowed |
| --- | --- |
| Direct calls to public CORS-enabled endpoints (STAC API, COG assets) | Self-hosted sidecar / reverse proxy |
| External platform authentication endpoints (openEO OIDC, PC SAS signing) | Self-hosted API gateway / CORS proxy |
| Static hosting (any static server / CDN) | Basemaps or catalogues that need an API key |

### 1.3 Non-goals

- No node-graph orchestration — the script is the orchestration
- No tool parameter form UI — keep only the script
- First version does not support Zarr / GeoParquet / FlatGeobuf / PMTiles rendering (flagged as later work)
- No full GeoLibre application shell, no DuckDB-WASM, no sidecar

---

## 2. Overall architecture

```
┌───────────────────────────────────────────────────────────────┐
│  Browser (single-page app · React + TS + Vite)                  │
│                                                               │
│  ┌────────────┐  ┌──────────────────────────────────────────┐ │
│  │  MapLibre  │  │  UI sidebar                              │ │
│  │  GL JS     │  │  • layer panel                           │ │
│  │  + controls│  │  • Monaco script editor (ctx.d.ts hints)  │ │
│  │            │  │  • ctx console / openEO connect button   │ │
│  └─────┬──────┘  └──────────────────┬───────────────────────┘ │
│        │                            │ postMessage             │
│        │  addLayer / fit            ▼                         │
│        │              ┌─────────────────────────────────────┐ │
│        │              │  Single long-lived Web Worker        │ │
│        │              │  (script engine)                     │ │
│        │              │  ┌───────────────────────────────┐   │ │
│        │              │  │ ctx (three-part API)           │   │ │
│        │              │  │  stac / raster·vector / map    │   │ │
│        │              │  │  run / plugin / openeo         │   │ │
│        │              │  └───────────────────────────────┘   │ │
│        │              │  new Function("ctx", code) runs script │ │
│        │              │  ctx.checkCancel() cooperative cancel │ │
│        │              └─────────────────────────────────────┘ │
│        │                     │           │           │        │
│        │          ┌──────────┘           │           │        │
│        │          ▼                      ▼           ▼        │
│        │  geolibre-wasm main    browser_wasi_shim  @openeo/   │
│        │  (wasm-bindgen typed)  (tools + plugins)  js-client  │
│        └──────────┬──────────────────────┬───────────┬────────┘
│                   ▼                      ▼           ▼
└───────────────────┼──────────────────────┼───────────┼────────┘
            transfer zero-copy COG / vector bytes      │      OIDC+PKCE / job
                   │                      │           │
        ┌──────────▼──────────┐            │   ┌───────▼────────┐
        │  External endpoints │            │   │ openEO backend │
        │  • Element84 Earth  │            │   │ (cloud compute)│
        │    Search (CORS)    │            │   │ result -> STAC │
        │  • Planetary Comp.  │            │   │ Item           │
        │    (SAS signed in   │            │   └────────────────┘
        │    the browser)     │            │
        └─────────────────────┘            │
```

---

## 3. Decision record (all confirmed)

### Branch 1 · Positioning and boundary

| Decision | Conclusion | Rationale / cost |
| --- | --- | --- |
| Prototype positioning | Chain validation + a curated 5–10 tools | Proving the whole chain runs is enough; no full feature set |
| Pure-frontend boundary | Zero self-hosted backend; public CORS and external auth endpoints accepted | Preserves the core value: open a link and it works |

### Branch 2 · Spatial analysis kernel

| Decision | Conclusion | Rationale / cost |
| --- | --- | --- |
| Tool source | `geolibre-wasm` (pure WASM tools), not full GeoLibre | The user explicitly does not want the full app or a sidecar |
| Script shape | JS/TS orchestration, Web Worker sandbox, WASM is the underlying engine | Avoids forcing users onto a Rust -> WASM toolchain |
| Library API status | First-class exposure + a few high-level abstractions (`ctx.raster` / `ctx.vector` / `ctx.run`) | Allows pixel-level custom computation while keeping convenient entry points |
| Orchestration UI | Script only; no node graph, no tool forms | A node-graph engine would swallow the prototype |
| Custom WASM extension | browser_wasi_shim WASI plugin, `/work` file convention, called via `ctx.plugin` | Isomorphic with geolibre-wasm; avoids Extism's COOP/COEP requirement and a second framework |
| Worker model | One long-lived worker + serial scripts + zero-copy transfer + cooperative cancel | Avoids paying the ~24MB wasm cold start each run; geolibre-wasm is single-threaded anyway |

> On Extism: it is the standard plugin framework (host-function authorization, multi-language PDKs), but background threads in the browser depend on `crossOriginIsolated`, which needs COOP/COEP headers from the server and conflicts with pure static hosting, plus it introduces a second plugin protocol. For the prototype, browser_wasi_shim is the choice.

### Branch 3 · Map rendering and the STAC chain

| Decision | Conclusion | Rationale / cost |
| --- | --- | --- |
| Map engine | MapLibre GL JS | Same ecosystem as geolibre-wasm; `maplibre-gl-components` turns STAC search + COG/Zarr/vector rendering into off-the-shelf controls |
| STAC discovery | UI uses `StacSearchControl`, scripts use a thin `ctx.stac` wrapper | Data discovery is map interaction, decoupled from analysis orchestration |
| Catalogue choice | Element84 Earth Search (CORS-friendly) + Planetary Computer public tier | Neither needs a key; PC asset URLs are SAS-signed in the browser (`/api/sas/v1/sign?href=`, **valid 15–45 min**, and `msft:expiry` rides on the SAS JSON response, not on the STAC asset) |
| Local/cloud unified abstraction | Data unit is always STAC-like; `ctx.run` local, `ctx.openeo` cloud; results are STAC Items rendered the same way | A script only swaps the function name; openEO collections are themselves STAC-compliant |
| Rendering scope | First version: COG + vector only; basemaps only from key-free sources (OSM / OpenFreeMap) | Every extra format is another CORS/rendering boundary; Zarr etc. stay as extension points |

> Engine comparison: OpenLayers' `ol-stac` (Apache 2.0, v1.2.0+) has the deepest native COG support but STAC search must be hand-written; Cesium is strongest for real 3D but explicitly does not support STAC search. The project's main line is "STAC -> COG analysis", and MapLibre is the only option with the whole chain out of the box.

### Branch 4 · Script engine and ctx API

| Decision | Conclusion | Rationale / cost |
| --- | --- | --- |
| Editor | Monaco + JavaScript + `ctx.d.ts` type hints | TS language service is pure frontend (Vite `?worker` loads ts.worker); `ctx.*` gets autocomplete |
| Execution | `new Function("ctx", code)` inside the worker, zero transpilation | Sandbox relies on injecting only `ctx`; the worker must actively block `importScripts` etc. |
| ctx design | Three-part grouping (data -> analysis -> map), uniformly async Promises | Flat, not nested |
| Script persistence | localStorage autosave + explicit export/import `.json` | No URL sharing (code + data references get too long and leak) |
| Result rendering | Script explicitly calls `ctx.map.addLayer()`, intermediates are never auto-stacked | Avoids layer explosion |

### Branch 5 · Cloud analysis (openEO) — login leaves the browser, see ADR-0010

The analysis below stands, with one amendment from probing CDSE to the end: no browser-only OAuth flow exists (the client that accepts our origin has no device grant; the client that has one refuses our origin; the dashboard exposes no redirect-URI field; dynamic registration is closed). Login is a device-code grant run in a terminal once per session, and the resulting user access token is pasted into the app (ADR-0010).

| Decision | Conclusion | Rationale / cost |
| --- | --- | --- |
| Authentication | OIDC + PKCE (`authorization_code+pkce`), triggered only by an explicit "connect cloud" click | Standard browser SPA flow, no client secret; the openEO spec mandates CORS support on backends |
| Execution split | Local `ctx.run` for small data / instant; `ctx.openeo` for large data / long time series | Clear division of labour |
| Result return | Batch job -> `getResultsAsStac()` -> result loaded as a STAC Item | Isomorphic with local results, same render pipeline; cost is encapsulating the job state machine |

### Branch 6 · Engineering shape and acceptance

| Decision | Conclusion | Rationale / cost |
| --- | --- | --- |
| Stack | React + TS + Vite+ (`vp`) | `maplibre-gl-components` has an official React entry, but it wraps only the display controls — **no React wrapper for StacSearch / StacLayer / ZarrLayer / AddVector**, so those mount imperatively in a `useEffect` |
| Star chain | Draw a bbox -> search STAC for Sentinel-2 -> NDVI -> render back | One pass validates four links: STAC search, direct CORS access, local WASM analysis, result rendering |
| Supporting validation | (1) a custom plugin `.wasm` running on the same scene; (2) an openEO NDVI batch job compared side by side | Covers sandbox extension and the cloud chain |
| Success criteria | Zero self-hosted backend / zero key throughout; small data produces a result within 2 seconds; single page, no reload | Hard targets |

---

## 4. ctx API contract (development baseline)

```js
// ── data discovery and read ─────────────────────
ctx.stac.search({ url, bbox, datetime, collections, query })  // -> Promise<ItemCollection>
ctx.stac.sign(item)                                          // -> asset URLs with SAS attached (PC)
ctx.fetchCOG(url)                                            // -> Promise<Uint8Array> (signing/range requests)
ctx.raster.read(bytes)                                       // -> GeoTiffReader (read_band_f64 / info)
ctx.vector.toArrow(bytes, format)                            // -> Uint8Array (Arrow IPC)

// ── analysis execution ──────────────────────────
ctx.run(toolId, { args, input })                             // -> Promise<files> (local WASI tool)
ctx.plugin(wasmBytes, input)                                 // -> Promise<files> (custom WASI plugin)
ctx.openeo.connect(url)                                      // OIDC+PKCE connect
  .loadCollection(id, bbox, date)
  .process(graph)
  .submit()                                                  // -> Promise<STAC Item> (job state machine)

// ── map write-back ──────────────────────────────
ctx.map.addLayer(stacItem | cogBytes | geojson, { name, style })
ctx.map.fit(bounds)

// ── helpers ─────────────────────────────────────
ctx.log(...)
ctx.checkCancel()
```

**Conventions**

- `/work` in-memory filesystem: inputs mounted by filename, tool/plugin outputs read back from `files`
- Raster output is COG, vector output is GeoJSON / Arrow IPC
- Every async call returns a Promise; scripts compose with `async/await`

---

## 5. Key data flows

**Main chain (local NDVI)**

```
StacSearchControl picks a scene -> stac item -> ctx.fetchCOG(B04/B08)
  -> ctx.raster.read(...).read_band_f64() -> NDVI (or ctx.run("ndvi"))
  -> COG bytes -> ctx.map.addLayer(...) -> deck.gl COGLayer renders
```

**Custom plugin chain**

```
user uploads plugin.wasm -> File -> ArrayBuffer -> ctx.plugin(bytes, {input.tif})
  -> WASI instantiation (PreopenDirectory /work) -> plugin reads /work/input, writes /work/output
  -> files["output.tif"] -> ctx.map.addLayer(...)
```

**Cloud chain** (login is a terminal device-flow grant + pasted token, per ADR-0010)

```
click "connect openEO" -> OIDC+PKCE login -> con.buildProcess()
  -> load_collection -> save_result("GTiff") -> createJob -> startJob -> monitorJob
  -> getResultsAsStac() -> STAC Item -> ctx.map.addLayer(...) (isomorphic with local results)
```

---

## 6. Verified technical facts

| Component | Fact |
| --- | --- |
| `geolibre-wasm` | v1.9.0, MIT, ships TS declarations; two entry points over two wasm binaries (`.` 6.5 MiB wasm-bindgen / `./tools` 22.8 MiB WASI CLI, ~29.4 MiB raw, ~10 MiB gz — load `./tools` lazily); **1063 native tools, 1066 callable ids**, of which v1 exposes five; every raster call is synchronous over whole in-memory bytes, but `CogStream` gives windowed tile reads once the app supplies HTTP range fetching; errors are thrown as raw **strings**, not `Error`s; no memory cap (wasm32 4 GiB); Vite needs `optimizeDeps.exclude` |
| WASI shim | `@bjorn3/browser_wasi_shim`, pure JS implementation of a subset of `wasi_snapshot_preview1` |
| `maplibre-gl-components` | v0.33.0, MIT, maintained by opengeos; includes StacSearchControl / StacLayerControl / CogLayerControl (deck.gl COGLayer) / ZarrLayerControl / AddVectorControl; `CogLayerControl` loads `@developmentseed/deck.gl-geotiff` through a dynamic import, so those peers must be installed or the layer throws at runtime; `corsProxy` exists **only** on `AddVectorControl` |
| Planetary Computer | SAS signing endpoint needs no key or registration; tokens valid **15–45 min**; the STAC metadata API needs no token |
| `@openeo/js-client` | v2.12.0, supports API 1.x, works in the browser; OIDC standardises `authorization_code+pkce`; the openEO API spec mandates CORS; provides `getResultsAsStac()` |
| Monaco | Under Vite, `?worker` loads ts.worker for a pure-frontend TS language service. The `esm/vs/...` import path breaks on monaco ≥ 0.56 (exports map); use `monaco-editor/language/typescript/ts.worker?worker`. `vite-plugin-monaco-editor` was last published in 2022 — do not depend on it |

---

## 7. Risks and hard limits

| Risk | Description | Mitigation |
| --- | --- | --- |
| WASM memory ceiling | ~4GiB single-threaded; very large imagery will fail | Tile the processing, or go to openEO cloud compute |
| SAS token expiry | PC tokens expire in 15–45 min | Check `msft:expiry` in the SAS JSON and re-sign ahead of time |
| Catalogue CORS differences | Some STAC catalogues are not CORS-friendly | First version locks Element84 / PC; `corsProxy` as an optional fallback (never self-hosted) |
| openEO backend differences | Collection ids / band names / result formats differ per backend; not every backend supports COG results | Demo connects to one backend only; treat results as GTiff first |
| `new Function` security | User code runs in the worker, which still has `fetch` / `importScripts` | Inject only `ctx`; shadow dangerous globals as needed; acceptable for a prototype |
| Monaco on mobile | Weak touch editing support | The prototype targets desktop browsers |

---

## 8. Later extension points (not in the first version)

- Zarr / GeoParquet / FlatGeobuf / PMTiles rendering (`maplibre-gl-components` already supports them)
- 3D / 3D Tiles (MapLibre three plugin or Cesium)
- Multiple concurrent workers (parallel analysis at the cost of memory xN and cold starts)
- Extism plugin framework (needs cross-origin isolation + standard host-function authorization)
- Project files (`.geolibre.json` style) instead of localStorage
- Script sharing (URL / cloud)

---

## 9. Amendments (2026-12-07 wayfinding round)

- The destination of the current planning effort is an implementation-ready plan (spec plus ordered build tasks); no application code is written while planning.
- Delivery is milestone-gated: M1 bbox -> Sentinel-2 -> COG -> local NDVI -> render; M2 custom WASI plugin; M3 **openEO job** on CDSE, with a manual token bridge: a device-code grant in a terminal once per session, token pasted into the page, held in memory (ADR-0010). M2/M3 are only detailed once the preceding milestone proves out.
- The openEO backend targeted for the cloud chain is Copernicus Data Space Ecosystem (CDSE). Browser-only OAuth is impossible there (ADR-0010), so the app is token-in: `ctx.openeo.connect(token)` with a token obtained from a terminal device-code grant, held in memory only.
- The prototype is deployed to GitHub Pages (static, project base path `/cloud-wasm-gis/`; no COOP/COEP headers, so `crossOriginIsolated` is unavailable by design).
- NDVI in M1 is computed in JavaScript over bands decoded with `ctx.raster.read(...).read_band_f64()`, not via a WASI tool; the tool path is proved separately at M2.
- The script sandbox shadows `fetch`, `XMLHttpRequest`, `WebSocket`, `Worker`, `importScripts`, and `eval` inside the `new Function` scope; this is an ergonomics boundary, explicitly not a security boundary.
- The toolchain is Vite+ (`vp`): scaffolding, dev, build, Vitest, and format/lint/types all go through `vp`; a direct `vite`/`vitest`/`eslint` invocation is a defect (ADR-0008).
- Acceptance is verified by a Playwright smoke test covering the star chain, plus a manual checklist for the plugin and openEO chains.
- Every external fact in §6 was re-verified against the shipped packages on 2026-12-07. Corrections: geolibre-wasm ships **1063** native tools (1066 callable ids with the 3 JS intercepts); Planetary Computer SAS tokens live **15–45 minutes** (not 24 h) and `msft:expiry` is not on the STAC asset; `@openeo/js-client` is **CJS/UMD, not ESM**; `maplibre-gl-components`'s React entry omits StacSearch/StacLayer/Zarr/AddVector wrappers; Monaco must be imported via the exports map (`monaco-editor/language/typescript/ts.worker?worker`). Full evidence: `research/tech-facts-verification.md`.
- `ctx.raster` is pinned by real declarations, not by the original design's guess: `new GeoTiffReader(Uint8Array)` parses a whole file synchronously into `read_band_f64(band)` and friends, while `CogStream(headerPrefix)` + `levels_json()` + `tiles_for_window()` + `decode_tile_f64()` gives windowed tile reads. The library performs **no** network I/O, so HTTP range fetching, the header-probe loop, and the tile mosaic are application code. See #3.
- The plugin contract holds with five corrections: `{ debug: false }` is mandatory, the preopen must be `fds[3]` named `/work`, argv is `["plugin", toolId, …]`, the exit code is the return value of `wasi.start(instance)`, and `readonly` inputs only fail at write time. Because `_start` is synchronous, a runaway plugin **cannot** be cancelled in-worker — the only stop is `worker.terminate()` and a fresh worker (ADR-0004's cooperative cancel covers scripts, not plugins). No host-side memory cap exists; cap at link time with `--max-memory`. See #5.
- The byte→layer path is pinned: worker-held COG bytes go straight into deck.gl's `COGLayer` (via `MapboxOverlay`), because `COGInput` accepts an `ArrayBuffer` and the layer reprojects on the GPU; NDVI output is encoded to an RGBA PNG with `OffscreenCanvas.convertToBlob()` and shown as a MapLibre `image` source after lon/lat resampling. No blob URL for COGs, no `addProtocol` (it would require in-worker Mercator reprojection, and Sentinel-2 is UTM), OPFS only as a fallback. See #4 and #9.
- The kernel surface is **curated, not proxied**: `geolibre-wasm` publishes 1066 callable ids, and v1 exposes five (`raster_calculator`, `reproject_raster`, `extract_cog_subset`, `clip_raster_to_polygon`, `raster_summary_stats`). Probing showed 421 of 428 raster tools make `--output` optional and return success with no bytes, in-place tools lose their result to the runner's harvest filter, and argv grammar is per-tool and unvalidated — so a generic `run.tool` would make "worked" and "produced nothing" indistinguishable. M1 needs none of the five. See #12 and `docs/ctx-api.md`.
- CDSE is browser-viable for the API surface (job create, poll, `getResultsAsStac()`), but two constraints bind M3: the OAuth redirect URI is a strict whitelist that must be proven for the Pages origin before the flow is built, and presigned result assets carry no CORS headers, so raster bytes cannot be fetched from `s3.waw3-1.openeo.v1.dataspace.copernicus.eu` — the `items11/{user_base64}/{secure_key}` route on the CORS-open API host must be proven or M3 shows metadata only. See #6, #14, and ADR-0007.
- Both constraints were then probed to the end on 2026-12-07. Browser-only OAuth is impossible: the SPA option grants `authorization_code` (the authorize error moves from `invalid_request` to `Invalid parameter: redirect_uri`) but the Dashboard exposes **no redirect-URI field**; dynamic registration answers `403 insufficient_scope` (`Policy 'Trusted Hosts' rejected request`); and the origin whitelist is per-client, so the default client that accepts the device grant answers `403 Invalid origin` for the Pages origin while our own client accepts the origin and has no device grant. The chain survives via a **manual token bridge**: device-code grant in a terminal, token pasted into the page, memory only, `ctx.openeo.connect(token)` — no OAuth in the app, no secret anywhere (ADR-0010).

---

## Appendix · Acceptance checklist

- [ ] A drawn bbox retrieves Sentinel-2 from Element84 and shows footprints
- [ ] The script editor autocompletes `ctx.*`
- [ ] The NDVI main chain produces a layer within 2 seconds of pressing run (small data)
- [ ] Upload a custom `.wasm` plugin; `ctx.plugin` runs it and renders the result
- [ ] `curl` against the default CDSE client prints a `verification_uri` + `user_code`, approving it yields an access token, and pasting that token into the page connects the openEO backend
- [ ] After an openEO batch job finishes, the result loads as a STAC Item next to the local result — *if* the `items11/{user_base64}/{secure_key}` raster-bytes route is proven (#14)
- [ ] No self-hosted backend, no API key, single page, no reload, end to end
