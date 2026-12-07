# Tech facts verification — browser-only GIS prototype

Checked 2026-12-07. Environment: Windows, Node 26.14.0, npm 11.21.3. `npm view` resolves to
`registry.npmmirror.com` here, so every version below was re-checked against
`https://registry.npmjs.org/<pkg>/latest`; tarballs were unpacked and inspected, and the
WASI binary / Vite builds were actually executed where that was the only way to answer.

## Verdict table

| # | Claim | Status | Headline |
|---|---|---|---|
| 1 | `geolibre-wasm`: exists, MIT, TS types, `.` + `./tools` entries, ~1066 tools, Vite `optimizeDeps.exclude` note | **VERIFIED** (count is 1063, not 1066) | 1.9.0, both entry points + `.d.ts` present |
| 2 | `maplibre-gl-components`: STAC/COG/Zarr/vector controls, React entry, `corsProxy` | **PARTLY FALSE** | All 5 controls exist; React entry exists but has **no** STAC/Zarr/AddVector wrappers; `corsProxy` only on `AddVectorControl` |
| 3 | `@bjorn3/browser_wasi_shim` API for preview1 + preopened `/work` | **VERIFIED** | 0.4.2, WASI/Fd/File/OpenFile/PreopenDirectory all exported |
| 4 | `@openeo/js-client`: ESM, in-browser PKCE, `getResultsAsStac()`, CORS mandated | **PARTLY FALSE** | 2.12.0 works but is **CJS/UMD**, not ESM; PKCE + `getResultsAsStac()` real; spec says CORS **SHOULD**, headers are MUST |
| 5 | Planetary Computer: keyless `sign?href`, 24 h TTL, CORS, `msft:expiry` on signed URLs | **PARTLY FALSE** | Keyless + CORS verified; TTL is **15–45 min**, not 24 h; `msft:expiry` is on the SAS JSON, **not** on STAC assets |
| 6 | Earth Search: CORS, no key, current S2 collection id | **VERIFIED w/ caveat** | CORS `*`, no key; v1 has both `sentinel-2-c1-l2a` (current C1) and legacy `sentinel-2-l2a` |
| 7 | Monaco `?worker` TS language service under Vite; `vite-plugin-monaco-editor` maintained | **PARTLY FALSE** | `esm/vs/...` path breaks on monaco ≥0.56 (exports map); `monaco-editor/language/typescript/ts.worker?worker` works; plugin last published 2022 |
| 8 | OSM raster + OpenFreeMap usable without key | **VERIFIED (policy), CORS unverified** | Policy allows it with UA/Referer/attribution/no bulk; OSM host unreachable from this network |

---

## 1. `geolibre-wasm`

- Registry (upstream): <https://registry.npmjs.org/geolibre-wasm/latest> → **1.9.0**, license **MIT**,
  `unpackedSize` 31.7 MB, sole dependency `@bjorn3/browser_wasi_shim: ^0.4.2`.
- `package.json` in the tarball:
  ```json
  "exports": {
    ".":      { "types": "./geolibre_wasm.d.ts", "default": "./geolibre_wasm.js" },
    "./tools":{ "types": "./tools.d.ts",        "default": "./tools.mjs" }
  }
  ```
  `geolibre_wasm.d.ts` ships (`types` field set). `.` is the wasm-bindgen OO API
  (`GeoTiffReader`, `CogBuilder`, `CogStream`, `vector_to_binary`, `vector_to_arrow_ipc`,
  `RoutingGraph`, …). `./tools` is the WASI runner: `initTools`, `listTools`, `listManifests`,
  `runTool`, `extractCogSubset`, `extractWmsSubset`, `extractXyzTileSubset`
  (`runTool(tool, { args, input })` → `{ exitCode, stdout, files }` over an in-memory `/work`).
- **Tool count: 1063** (not 1066). Measured by running the shipped binary:
  ```
  node: WebAssembly.instantiate(geolibre-cli.wasm, new WASI({version:'preview1',
        args:['geolibre-cli.wasm','list']}).getImportObject())
  → 1063 lines, first `abs`, last `zonal_statistics`; `manifests` also returns 1063.
  ```
  No version of the README/repo states a count, so "~1066" is close but should not be quoted as exact.
- Vite note is present verbatim in the README: *"Bundler users (Vite, etc.): exclude this package from
  dependency pre-bundling so the `new URL("./geolibre-cli.wasm", import.meta.url)` reference is preserved
  (e.g. Vite's `optimizeDeps.exclude`)."*
- Sources: <https://www.npmjs.com/package/geolibre-wasm>, <https://github.com/opengeos/geolibre-rust>.

## 2. `maplibre-gl-components`

- **0.33.0**, MIT, maintainer **giswqs** (Qiusheng Wu, opengeos), 72 published versions, published
  5 days before the check. <https://registry.npmjs.org/maplibre-gl-components/latest>.
- Entry points: `"."`, `"./react"` (`dist/react.mjs`), `"./style.css"`. So a React entry point exists —
  but `dist/types/react.d.ts` exports only `ColorbarReact, LegendReact, HtmlControlReact, BasemapReact,
  TerrainReact, SearchControlReact, VectorDatasetReact, InspectControlReact, ViewStateControlReact,
  ControlGridReact, CogLayerReact, MinimapControlReact` (+ hooks). **No React wrapper for StacSearch,
  StacLayer, ZarrLayer or AddVector.**
- Controls are exported from the main entry (`dist/types/index.d.ts:13-19`): `CogLayerControl`,
  `ZarrLayerControl`, `AddVectorControl`, `StacLayerControl`, `StacSearchControl`.
- `CogLayerControl` really uses deck.gl's `COGLayer`, but through a dynamic import:
  `const { COGLayer } = await import("@developmentseed/deck.gl-geotiff")`
  (`dist/ControlGrid-DUuD0rxa.js`). `MapboxOverlay` comes from `@deck.gl/mapbox`, Zarr from
  `@carbonplan/zarr-layer`. **Consumers must install those peers themselves** or the layers throw at runtime.
- `corsProxy`: declared only on `AddVectorControlOptions` (`dist/types/lib/core/types.d.ts:2032`,
  *"CORS proxy URL prefix for fetching files from servers without CORS. The URL will be appended."*).
  STAC controls have no `corsProxy` option.
- PC support is built in: the STAC search bundle carries
  `https://planetarycomputer.microsoft.com/api/sas/v1/token` plus a cached SAS manager
  (`getToken(collection)` → `{ token, msft:expiry }`, 300 s refresh buffer, `signUrl` appends `?<token>`),
  and default catalogs `lp = [{Element84 Earth Search, https://earth-search.aws.element84.com/v1},
  {Microsoft Planetary Computer, https://planetarycomputer.microsoft.com/api/stac/v1}]`.
  It also hardcodes `https://earth-search.aws.element84.com/v1/collections/sentinel-2-l2a/items/`.
- Peer deps (all `optional: true` in `peerDependenciesMeta`): `maplibre-gl >=5.24.0`,
  `@deck.gl/core|geo-layers|mapbox|mesh-layers >=9.3.2`, `@developmentseed/deck.gl-geotiff >=0.7.0`,
  `@carbonplan/zarr-layer >=0.5.0`, `react`/`react-dom >=19.2.6`, `three >=0.178.0`, `jspdf >=4.2.1`,
  `@geoman-io/maplibre-geoman-free >=0.5.0`, `@dvt3d/maplibre-three-plugin >=1.6.0`.
  Current `maplibre-gl` latest is 6.21.0 — inside the range.
- Sources: <https://www.npmjs.com/package/maplibre-gl-components>,
  <https://github.com/opengeos/maplibre-gl-components>.

## 3. `@bjorn3/browser_wasi_shim`

- Name valid: **0.4.2**, `MIT OR Apache-2.0`, ESM-only (`type: module`, single `"."` export),
  <https://registry.npmjs.org/@bjorn3/browser_wasi_shim/latest>.
- Exports (`typings/index.d.ts:1-7`): `WASI`, `WASIProcExit`, `Fd`, `Inode`, `File`, `Directory`,
  `OpenFile`, `OpenDirectory`, `PreopenDirectory`, `ConsoleStdout`, `SyncOPFSFile`, `OpenSyncOPFSFile`,
  `strace`, `* as wasi` (defs).
- `WASI` signature: `constructor(args: Array<string>, env: Array<string>, fds: Array<Fd>, options?: {debug?: boolean})`,
  plus `wasiImport`, `start(instance)`, `initialize(instance)`.
- `PreopenDirectory(name: string, contents: Map<string, Inode>)`, `File(data, {readonly})`,
  `Directory(Map<string, Inode> | [string, Inode][])`, `OpenFile(file)`.
- README shows exactly the target pattern (stdin `OpenFile(new File([]))`, `ConsoleStdout.lineBuffered`,
  `new PreopenDirectory(".", [...])`, `WebAssembly.instantiate(wasm, {"wasi_snapshot_preview1": wasi.wasiImport})`).
- Caveat stated by the project: *"Implementation status: A subset of wasi_snapshot_preview1 is implemented.
  The rest either throws an exception, returns an error or is incorrectly implemented."*
  Enough for a preopened `/work` dir; not a full WASI.
- Source: <https://github.com/bjorn3/browser_wasi_shim>.

## 4. `@openeo/js-client`

- **2.12.0**, Apache-2.0, last modified 2026-04-17. <https://registry.npmjs.org/@openeo/js-client/latest>.
- **Not ESM-native**: `main: "src/openeo.js"` (CommonJS `require`), `types: "openeo.d.ts"`, no `module`
  and no `exports` field. Ships `openeo.min.js`, a UMD bundle whose externals are `axios` and the `Oidc`
  global (`openeo.min.js` header: `module.exports=t(require("axios"),require("Oidc"))`).
  README
