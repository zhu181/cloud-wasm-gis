# geolibre-wasm 1.9.0 — published tool inventory (answers #12)

Probe: `npm pack geolibre-wasm@1.9.0` in a scratch dir outside the repo, extract, then run the shipped
runner with Node 26.14.0 and `@bjorn3/browser_wasi_shim@0.4.2`:

```js
await initTools(new Uint8Array(fs.readFileSync("geolibre-cli.wasm")));
const ids  = await listTools();      // 1066
const mans = await listManifests();  // 1066
```

Full dump of `id | display_name | summary | params` for all 1066 is reproduced by
`JSON.stringify(await listManifests())`; the counts below are from that JSON. Not committed (one-file task).

## 1. What the package actually ships

`package.json` `exports`: `.` → `geolibre_wasm.js` (wasm-bindgen library, 6.5 MiB), `./tools` → `tools.mjs`
(runner, 70 KB). `dependencies`: only `@bjorn3/browser_wasi_shim`. `bin`: none — there is no CLI entry point;
the "CLI" is `geolibre-cli.wasm` (22.8 MiB) driven by `tools.mjs`.

`tools.mjs:13` imports the library too:
```js
import initGeoLibre, { CogBuilder, CogStream, GeoTiffReader, PmtilesExtractor, transform_bbox_epsg, ... } from "./geolibre_wasm.js";
```
so `import "geolibre-wasm/tools"` loads **both** wasm binaries (~29.4 MiB raw / ~10 MiB gz).

## 2. The count: 1066 published, 1063 WASI-native

`listTools()` = `exec(["list"])` + three ids pushed in JS when absent (`tools.mjs:193-200`); `listManifests()`
does the same (`tools.mjs:207-225`). Measured:

| quantity | n |
|---|---|
| `listTools()` / `listManifests()` total | **1066** |
| manifests with a `taxonomy` (i.e. emitted by the WASI binary) | **1063** |
| of those, `source: "whitebox"` / `source: "geolibre"` | 733 / 333 (sums to 1066 incl. 3 JS) |
| manifests with `taxonomy` absent | 3 — `extract_cog_subset`, `extract_wms_subset`, `extract_xyz_tile_subset` |
| ids in `list` but not `manifests`, or vice versa | 0 |

So the design doc's "1063 tools (not 1066)" is **correct for the WASI suite** and wrong only about the JS
surface: 1063 native + 3 JS-only manifests = 1066 ids a caller can pass to `runTool`. `stability` is
`"Stable"` on all 1063 native manifests. `license_tier`: 1063 `open`, 3 `Open`.

## 3. Families (the package's own `taxonomy`)

9 categories, 53 subcategories, all 1066 manifests carry one except the 3 JS extras.

| Family | subcats | n | representative ids |
|---|---|---|---|
| Raster | 9 | 220 | `abs`, `raster_calculator`, `focal_statistics`, `zonal_statistics`, `cell_statistics` |
| Vector | 12 | 309 | `add_field`, `buffer_vector`, `summary_statistics`, `shortest_path_network`, `reproject_vector` |
| Remote Sensing | 10 | 179 | `ndvi_based_emissivity`, `band_collection_statistics`, `k_means_clustering`, `change_vector_analysis` |
| Terrain | 7 | 111 | `slope`, `aspect`, `accumulation_curvature`, `elevation_percentile` |
| Hydrology | 6 | 105 | `basins`, `breach_depressions_least_cost`, `raster_streams_to_vector` |
| LiDAR | 4 | 67 | `lidar_info`, `classify_lidar`, `las_to_shapefile`, `lidar_construct_vector_tin` |
| Conversion | 4 | 59 | `vector_convert`, `raster_to_tiles`, `write_pmtiles`, `write_geoparquet` |
| Projection | 1 | 13 | `reproject_raster`, `reproject_vector`, `assign_projection_vector` |
| JS-only extract | — | 3 | `extract_cog_subset`, `extract_wms_subset`, `extract_xyz_tile_subset` |
| **Total** | **53** | **1066** | |

Subcategory counts, for orientation — Raster: General 107, Overlay Math 35, Interpolation 23, Distance & Cost
14, Multidimensional 11, Spatial Statistics 10, Zonal 8, Local Neighborhood 6, Reclassify & Mask 6. Vector:
Spatial Statistics 62, Cartography 36, Geometry Processing 36, Network 31, Sampling & Gridding 27, Overlay 24,
3D 22, Attribute 21, Linear Referencing 17, Space-Time 16, Shape Metrics 16, Online Data 1. Remote Sensing:
Filters 46, OBIA 33, SAR 26, Enhancement 22, Classification 21, Spectral 9, Change Detection 7, Edge 7,
Radiometric 5, Thermal 3. Conversion: Vector & Table I/O 25, Raster/Vector 15, Geometry & Topology 11,
Tiles & Web Formats 8. LiDAR: Filtering 22, Interpolation 17, Metrics 15, I/O 13. Terrain: General 44,
Derivatives 24, Multiscale 15, Visibility 13, Landform 8, Roughness 6. Hydrology: Flow Routing 25,
Depressions 24, Indices 16, Ordering 14, Watersheds 12, Network Extraction 9, Longitudinal 5.

## 4. Capability view (what the ticket asked for)

Grep-style counts over the 1066 manifests:

| Capability | n | convention | comes back as |
|---|---|---|---|
| Raster analysis (all) | 220 | `--input/--output` paths | `files["<name>.tif"]` if `--output` given |
| NDVI | **1** (`raster_calculator`, example named `ndvi`) | `--inputs=a.tif,b.tif --expression=...` | tiled Deflate GeoTIFF, f32 |
| GeoTIFF/COG **writers** (any tool with a raster output) | 428 | `--output` | raster file; only 9 make `output` required |
| GeoTIFF readers/reporters | 2 (`print_geotiff_tags`, `extract_cog_subset`) | `--input` | text report / COG bytes |
| Remote subset + remote fetch | **5** (intercepted, §5) | `--url` / bbox flags | COG / PMTiles / vector file |
| Vector dataset I/O (`Vector & Table I/O`) | 25 | `--input`, `--output` extension picks driver | vector file |
| Vector ops + geometry + shape metrics | 36 + 24 + 16 = 76 | `--input`, numeric flags, `--output` | vector file |
| Stats (tag `statistics`) | 32 | `--input`, field names | table/JSON/CSV file or stdout |
| Tiles & web formats | 8 | `--output` / `--output_dir` | `.pmtiles`, `.png` tree, H3 cells |
| PMTiles | 3 (`pmtiles_extract`, `vector_to_pmtiles`, `write_pmtiles`) | `--input`, `--output`, `--min_zoom` | `files["extract.pmtiles"]` |
| MBTiles | **0** | — | — |
| WMS / XYZ / OSM | 3 | `--url`, `--bbox`, `--bbox_crs` / `--west..--north` | COG / vector file |
| Text/JSON/table-only outputs | 84 tools | no output file, or `--output` optional | stdout envelope, or file |
| Tools with no `output` param at all | 17 | e.g. `print_geotiff_tags`, `image_correlation` | stdout only |

## 5. Calling conventions, quoted

Everything native is one shape: tool id + argv over an in-memory `/work`, outputs harvested by walking it.

```js
// tools.mjs:250-257
export async function runTool(tool, opts = {}) {
  const { args = [], input = {} } = opts;
  if (tool === OSM_DOWNLOAD_TOOL_ID) return runOsmDownloadTool(args, input);
  if (tool === COG_SUBSET_TOOL_ID) return runCogSubsetTool(args, input);
  ...
  return exec([tool, ...args], input);
```

- **Native tools — `input` is a filename→bytes map, argv is `--input=/work/x.tif`.** Verified:
  `runTool("abs", {args:["--input=/work/in.tif","--output=/work/out.tif"], input:{"in.tif":tif}})` →
  `exitCode 0`, `files["out.tif"]` 3188 B, stdout `["running abs", "{\"cells_processed\":400,...}"]`.
- **Harvest drops top-level inputs** (`tools.mjs:180`): `... && !(prefix === "" && inNames.has(name))` —
  see §7 for the consequence.
- **Multi-input is one comma-joined flag, not repeated.** `--inputs=/work/nir.tif,/work/red.tif` worked;
  `--inputs=nir --inputs=red` failed with `validation error: expression has 2 raster variable(s) but 'inputs' has 1 path(s)`.
- **JS interception #1 — COG subset** (`tools.mjs:478-498`): parses `--url|--input`, `--bbox` as
  `minX,minY,maxX,maxY`, `--bbox_crs`, `--level/--resolution/--output_crs/--nodata`; default output key is
  `subset.tif` (`tools.mjs:472-476`); returns
  `stdout.push(JSON.stringify({ output: `/work/${key}`, bytes: bytes.byteLength }))` and
  `{ exitCode: 0, stdout, files: { [key]: bytes } }` — i.e. **bytes of a new COG**, not arrays.
- **#2 WMS subset** (`tools.mjs:502-527`) and **#3 XYZ mosaic** (`:531-555`): same envelope; WMS needs
  `--url --layers --bbox --bbox_crs`, XYZ needs `--url --zoom --bbox --bbox_crs`.
- **#4 PMTiles extract** (`tools.mjs:566-603`): `drivePmtilesExtractor` loops `wanted_json()/feed()` over a
  range reader, then `files[pmtilesOutputKey(flags.output)]` (default `extract.pmtiles`,
  `tools.mjs:664-668`). Accepts remote `--url` **or** local `--input`, not both.
- **#5 OSM download** (`tools.mjs:349-393`): chunks the bbox, POSTs Overpass itself, then
  `return exec([OSM_DOWNLOAD_TOOL_ID, ...args, "--overpass_response_prefix=/work/overpass_chunk_"], input)`
  (`:392`) — the native tool still does the parsing, so its `cache_dir`/`cache_ttl_hours` flags are inert
  (`grep -c cache tools.mjs` = 0).
- **Errors are not exceptions.** Non-zero exit is a normal return: `{ exitCode: 1, stdout: ["validation error:
  ..."], files: {} }`. A guest trap is the only throw: `new Error(describeTrap(argv, e, stdout), { cause: e })`
  (`tools.mjs:169`).
- **Network is implicit for every tool.** Any `input` value may be an `http(s)` URL and is fetched whole
  (`materializeInput`, `tools.mjs:124-133`); the intercepts additionally range-fetch and hard-fail with
  `server must support HTTP range requests (expected 206, got <status>)` (`tools.mjs:697`).

## 6. Per-family calling notes

| Family | `args` shape | `input` | result |
|---|---|---|---|
| Raster / Terrain / Hydrology (436) | `--input`, numeric/enum flags, `--output` | raster file bytes | GeoTIFF under `files`; **omit `--output` → nothing** |
| Remote Sensing (179) | same, often `--inputs` list | raster stack | raster or table |
| Vector (308) + Conversion I/O | `--input`, field flags, `--output` | vector bytes (any GDAL-ish format) | vector/CSV under `files`; 115 outputs required |
| LiDAR (67) | `--input`, `--output` or `--output_directory` | `.las/.laz/.copc` | file or directory tree |
| Projection (13) | `--input --epsg --output` | raster/vector bytes | file |
| Tiles (8) | `--output` or `--output_dir` | raster/vector bytes | `tiles/{z}/{x}/{y}.png` nested keys |
| JS extract (3) + PMTiles + OSM (5 total) | custom flag parsers, `--url` allowed | optional | always a file; `{output,bytes}` JSON |

## 7. What makes a generic `run.tool` bad for v1

1. **506 of 515 raster-output params are optional; omitting `--output` is silent data loss.** 421 tools have
   an optional raster output vs 9 that require one. Verified: `abs`/`slope` without `--output` return
   `exitCode 0`, `files: {}` and stdout `{"path":"memory://raster/1"}` — the bytes are unreachable through
   `runTool`. A generic surface cannot know the flag name or that it must be supplied.
2. **In-place tools are invisible.** `inplace_add/divide/multiply/subtract` have no output param and rewrite
   `/work/<input>`; `tools.mjs:180` excludes top-level input names from the harvest. Measured:
   `runTool("inplace_add", {args:["--input1=/work/a.tif","--input2=/work/b.tif"]})` → `exitCode 0`, `files: {}`,
   stdout `{"output":{...,"path":"/work/a.tif"}}`. Success, zero result.
3. **Per-tool argument grammar, unvalidated by the runner.** `runTool` passes argv straight to the guest;
   manifests describe params but nothing converts them. Real divergences found: comma-joined `--inputs`
   (repeating the flag silently keeps one), `--bbox=...` string plus a mandatory `--bbox_crs` that fails as
   `opts.bboxCrs must be a positive EPSG code` only inside the wasm call, and in-place tools whose manifest
   requires `input1`/`input2` while their example passes a scalar.
4. **Network is opt-out, not opt-in.** Any `input` string that looks like `http(s)://` is fetched whole
   (`tools.mjs:130`) — no Range, no CORS preflight of our choosing, no cancel — so a "local kernel" proxy can
   be made to download arbitrarily large files by a script.
5. **Stdout is not JSON.** Progress lines and reports share one array with the payload: `["running abs",
   "{...}"]`, `["reprojecting to EPSG:4326", "{...}"]`, and `print_geotiff_tags` returns its whole report as a
   nested, escaped `{"report":"..."}` string. Consumers must scan lines, not `JSON.parse(stdout.join(""))`.
6. **Text-only tools.** 84 tools return only text/JSON/table; 17 have no output param at all. Under a generic
   surface these are indistinguishable from a failed file-producing tool (both yield `files: {}`).
7. **Multi-call workflows.** 5 tools take `--output_dir` and emit a tree (`raster_to_tiles`, `split_raster`,
   `split_by_features`, `split_by_attributes`, `features_to_gtfs`), so a caller must then zip or enumerate
   nested keys; `download_osm_vector` additionally needs Overpass reachability and 4-attempt retry logic that
   lives in `tools.mjs:398-424`, not in the tool.
8. **Side effects outside `/work`: none found.** WASI only preopens `/work` (`tools.mjs:151`), and no manifest
   exposes a path param that escapes it. This is the one risk a proxy does *not* add.

## 8. Recommended v1 surface

Five ids, three of them shared across milestones. Nothing else in the 1066 earns a slot for these chains.

**M1 — bbox → STAC → COG → local NDVI: strictly none.** The design already computes NDVI in JS over
`ctx.raster.read(...).read_band_f64()` and renders via `CogBuilder`/PNG; `ctx.raster.load(window)` covers the
COG subset. Expose `raster_calculator` only if M1 must prove tool parity with the M2 path.

**M2/M3 — needed:**

| id | chain | why | redundant with `ctx.raster`? |
|---|---|---|---|
| `raster_calculator` | M1 parity, M2, M3 | Only tool that turns NIR+red COGs into an NDVI **file**; accepts `--auto_reproject`, preserves EPSG/nodata/transform (verified: tiled 512, Deflate, f32, EPSG 32633) | No — no band math in `ctx.raster` |
| `reproject_raster` | M2, M3 | Warps a plugin/openEO output into the map CRS; `ctx.raster` has no resampling | No |
| `extract_cog_subset` | M3 | Range-subsets a remote COG and **writes a COG file** (usable as an asset/provenance artifact), including `output_crs` and `nodata` fill | Mostly — `ctx.raster.load({window})` returns a window, not a file |
| `clip_raster_to_polygon` | M2 | AOI clip when the plugin input is a polygon, not a bbox | No |
| `raster_summary_stats` | M2, M3 | Cheap numeric assertion that a plugin/openEO raster matches the JS NDVI (count/min/max/mean/stdev/sum), works without `--output` (prints JSON) | Partly — `ctx.raster.stats` gives only min/max/mean/valid |

**Deliberately excluded:** `print_geotiff_tags` (text-only, duplicate of `GeoTiffReader.info_json`),
`slope`/`zonal_statistics`/`focal_statistics` (220-tool Raster family is out of scope for v1),
`extract_wms_subset`, `extract_xyz_tile_subset`, `download_osm_vector`, `pmtiles_extract`, `write_pmtiles`,
`raster_to_tiles` (no WMS/XYZ/OSM/PMTiles chain in M1–M3; basemaps are MapLibre's job).

## 9. If we proxy instead

Three strongest counter-arguments from the findings above:

1. **A generic call returns success with no bytes for most of the raster surface.** 421 of 428 tools with a
   raster output make `--output` optional, and `runTool` reports `exitCode 0, files: {}` when it is omitted
   (verified on `abs` and `slope`). A proxy must therefore encode per-tool knowledge — which flag, which
   default path, which tools are in-place — which is exactly the curated surface it claims to avoid, just
   hidden in a table of 1066 entries.
2. **The failure mode is silent, not loud.** In-place tools return `exitCode 0` with an empty `files` map
   because the harvest skips input names (`tools.mjs:180`); 17 tools have no output param; 84 return text
   only. With `exitCode 0` not being an exception by contract, the only way to distinguish "worked" from
   "produced nothing" is per-id output-type knowledge plus stdout heuristics that the package itself violates
   (progress lines mixed into JSON).
3. **The argv grammar is tool-specific and unvalidated.** `--inputs=a,b` vs repeated flags, `--bbox` + mandatory
   `--bbox_crs`, `input1/input2` vs `input`, `--output_dir` trees — none of it is checked by `runTool`, and
   errors surface as free-text `validation error:` lines with `exitCode 1`. Exposing 1066 of these to script
   authors is exposing 1066 ways to get a plausible-looking empty result; the five ids above cover every byte
   the three chains actually need.
