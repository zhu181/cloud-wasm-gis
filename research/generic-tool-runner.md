# geolibre-wasm 1.9.0 — generic tool runner: what is actually available (answers #63)

Probe (2026-12-24, Windows, Node v26.15.1): `npm pack geolibre-wasm@1.9.0` in a scratch directory
outside the repo, extracted, `@bjorn3/browser_wasi_shim@0.4.2` installed beside it. All package paths
below (`tools.mjs:180`, `geolibre_wasm.js:3442`, `tools.d.ts:1`) are relative to the unpacked package.
Repo evidence is cited by path from HEAD `f0861fd`. Probes: `probe.mjs` (manifest key/schema statistics),
`meta.mjs` (taxonomy, defaults, examples), `behave*.mjs` (invocation behaviour), `perf.mjs`
(load/memory/time), `checkout.mjs` (output-role recount). Not committed; the tarball's runner is the
source of truth. `research/geolibre-tool-inventory.md` and `research/geolibre-wasm-api.md` hold the
catalogue and API facts not repeated here.

## Verdict

- **The metadata is rich enough to build a tool browser and a coarse form validator, but not enough to
  validate an argv generically.** It gives `required`, scalar/enum/bool/string kinds, dataset kinds and
  input/output cardinality, but not the CLI grammar: the guest ignores unknown flags, coerces invalid
  booleans to `false`, accepts invalid enums, accepts prose-only aliases, and treats materialise/join
  semantics per tool (`average_overlay` repeated flags silently drops inputs; `cell_statistics` requires
  a comma list).
- **The raw runner succeeds without producing anything reachable for a large part of the surface.**
  873 of 1049 tools with output-kind params have all outputs optional; the harvest drops top-level input
  names (`tools.mjs:180`), so in-place tools lose their result; 17 tools have no output-kind param, and
  3 of those are JS extract manifests that still write files under a legacy `{type:"string"}` `output`.
- **Stdout is merged stdout+stderr progress and payload.** Text-only tools return their report on stdout
  (`files: {}`, `exitCode: 0`), sometimes double-encoded (`print_geotiff_tags`, `raster_summary_stats`
  without `--output`), so "success with no file" is ambiguous without per-tool knowledge.
- **The runner boundary is thin and mostly synchronous.** `runTool` builds a fresh WASI instance per
  call, preopens `/work` only, harvests new files recursively, and returns
  `{exitCode, stdout, files}`; non-zero exit is a normal return, guest traps throw. No abort/cancel,
  progress, memory cap, or output-size cap.
- **Lazy loading `./tools` does not fetch either wasm until used, but full metadata is not cheap.**
  Importing `tools.mjs` evaluates `geolibre_wasm.js` (132,772 B JS, no instantiation); `initTools(cli)`
  compiles 23,897,618 B in 49–69 ms with a ~74 MB RSS spike; `listManifests()` returns 2,122,917 B of
  JSON after 5,019–6,869 ms. The library wasm is only instantiated when a JS intercept runs.
- **Recommended boundary:** keep a per-call raw invocation seam (`id` + argv + flat input bytes →
  `{exitCode, stdout, files}`) separate from a cached catalogue seam and from result interpretation
  (output injection, in-place/text/tree classification, byte budget, timeout). The package adapter must
  accept an explicit CLI wasm source (Node cannot fetch a `file:` URL) and must run in a worker because
  `_start` blocks.

## 1. Package surface and lazily loading `./tools`

`package.json` exports `.` → `geolibre_wasm.js`, `./tools` → `tools.mjs`; the wasm files are not exported
through the exports map (repo relies on vendored copies, `docs/ctx-api.md:302`).

| Step | Measured | Notes |
|---|---|---|
| `import "geolibre-wasm/tools"` | 14–19 ms | `tools.mjs:13` statically imports `geolibre_wasm.js` (132,772 B); no wasm is fetched or instantiated |
| `initTools(cliBytes)` | 49–69 ms, RSS 54→128 MB, heap 5.5 MB | compiles 23,897,618 B `geolibre-cli.wasm`; default source is `new URL("./geolibre-cli.wasm", import.meta.url)` (`tools.mjs:104-114`) |
| `listTools()` | 30–52 ms | `exec(["list"])` plus 3 JS-only ids (`tools.mjs:193-205`) |
| `listManifests()` | 5,019–6,869 ms, RSS 128→151 MB, heap 8.8 MB | `exec(["manifests"])` JSON output is 2,122,917 B; then JS manifests/augmentation (`tools.mjs:207-247`) |
| `runTool("abs", …)` | 117 ms @256², 156 ms @1024², 585 ms @2048² | fresh WASI instance per call (`tools.mjs:145-190`) |
| first JS intercept | loads `geolibre_wasm_bg.wasm` (6,816,770 B) | `extract_*`/`pmtiles_extract` call `initLibrary()` (`tools.mjs:117-122, 579`); `initGeoLibre()` is only invoked by JS code, never at module load (`geolibre_wasm.js:3421-3455`) |

Correction to `research/geolibre-tool-inventory.md` §1: `import "geolibre-wasm/tools"` does **not** load
or fetch both wasm binaries. It evaluates the library's JS wrapper module; `geolibre_wasm.js` only
constructs `new URL('geolibre_wasm_bg.wasm', import.meta.url)` inside `__wbg_init_once`
(`geolibre_wasm.js:3431-3442`). The CLI wasm is compiled on first `initTools`/`runTool`/`listTools`/
`listManifests`; the library wasm only on the five JS-intercepted paths (or when a host calls the
library exports directly).

**Node loading trap:** in Node there is no `fetch` for `file:` URLs, so a caller must call
`initTools(bytes | URL | Response)` explicitly before any other `./tools` export; `initTools` caches
`_module` and later calls ignore `source` (`tools.mjs:104-114`). `tools.d.ts` documents this ("Omit
`source` in browsers/bundlers; pass the wasm bytes or a URL/Response in Node").

## 2. Per-Tool metadata: contents and gaps

`listManifests()` returns 1066 manifests (1063 native from the CLI + 3 JS-only manifests).
Raw manifest distribution:

| Field | Present | Notes |
|---|---|---|
| `id`, `display_name`, `summary`, `category`, `license_tier`, `source`, `params` | 1066 | `source`: whitebox 733 / geolibre 333; `license_tier`: `open` on 1063 native, `Open` on 3 JS |
| `taxonomy` | 1063 | absent on the 3 JS manifests; 8 categories, 53 subcategories |
| `defaults` | 1063 | `{}` on many; 308 contain placeholder-looking input paths |
| `examples` | 1063 | 496 have none, 563 have 1, 3 have 2, 1 has 3 |
| `stability` | 1063 | all `"Stable"` |
| `tags` | 1063 | |

Taxonomy categories across the 1063 native manifests: Raster 220, Vector 309, Remote Sensing 179,
Terrain 111, Hydrology 105, LiDAR 67, Conversion 59, Projection 13. The legacy `category` field differs
(Raster 548, Vector 342, Lidar 68, Conversion 53, Hydrology 32, Terrain 19, Other 4) — do not mix the
two. The 3 JS manifests carry only `id/display_name/summary/category/license_tier/source/params`.

### 2.1 Parameter schema

6185 params total (0 tools with zero params; max 41 params/tool). Per-param keys: `name`, `required`,
`description`, `schema` on all 6185; `data_kind` on 6149; `io_role` on 2729 (input 1485, output 1244,
absent on 3456). Required: 1874 true / 4311 false.

Schema shapes (299 distinct JSON shapes):

| `schema` shape | n params | Fields exposed |
|---|---|---|
| `{kind:"input", dataset, mode, cardinality}` | 1486 | `data_kind` + `dataset:{kind, geometry?}`; `mode`: existing 1477, existing_or_number 8, absent 1; `cardinality`: single 1400, multiple 85 |
| `{kind:"output", dataset, mode}` | 1244 | `mode:"new"` on all 1244; `dataset.kind` raster 515, vector 373, file 180, table 79, lidar 43, text 29, json 25 |
| `{kind:"scalar", scalar}` | 1701 | `scalar`: float 1295, integer 406 |
| `{kind:"bool"}` | 414 | |
| `{kind:"string"}` | 940 | |
| `{kind:"enum", options}` | 385 | 1–12 string options each; `label` null on every option (1642 total) |
| `{type:"string"}` | 15 | legacy shape, only in the 3 JS manifests |

`data_kind` counts over all params: number 1681, string 1325, raster 1303, vector 952, bool 414, file
187, text 29, lidar 112, table 119, json 27, absent 36.

85 `cardinality:"multiple"` params across 81 tools (names: `inputs` 55, `input_rasters` 16, `input` 4,
`t1_inputs` 2, `t2_inputs` 2, and one each of `rasters`, `input1`, `input2`, `factors`, `constraints`,
`similarity`). The schema has no `separator` or repetition rule.

### 2.2 Outputs and defaults

- 1049 tools have at least one output-kind param; 17 have none:
  `estimate_variogram`, `fit_variogram`, `image_autocorrelation`, `image_correlation`, `inplace_add`,
  `inplace_divide`, `inplace_multiply`, `inplace_subtract`, `print_geotiff_tags`,
  `random_forest_classification_fit`, `random_forest_regression_fit`, `root_mean_square_error`,
  `two_sample_ks_test`, `wilcoxon_signed_rank_test`, plus `extract_cog_subset`, `extract_wms_subset`,
  `extract_xyz_tile_subset` (those 3 declare a legacy `{type:"string"}` `output`, optional, and their
  JS intercepts write a COG with default key `subset.tif`).
- 873 tools have **all** output params optional (417 are raster-only); 177 output params across the
  rest are required (`output` 162, `output_dir` 5, `output_prefix` 3, `output_directory` 1,
  `destination` 1, `output_json` 1, `output_csv_file` 1, `report` 1, `out_min` 1, `out_max` 1).
- `defaults` value types: string 1074, bool 239, number 670, array 77, object 20; 9 default keys are not
  manifest params (`burn_streams_at_roads:behavior_mode`, `diff_of_gaussians_filter:sigma1`,
  `fd8_flow_accum:convergence_threshold`, `flow_length_diff:log_transform`,
  `k_means_clustering:auto_reproject`, `k_means_clustering:auto_reproject_method`,
  `rho8_flow_accum:esri_pntr`, `rho8_flow_accum:input_is_pointer`, `rho8_pointer:esri_pntr`);
  `defaults.output` appears on 87 manifests. **Defaults are illustrative, not safe auto-values**: 308
  of 1063 contain placeholder inputs (`input.tif`, `dem.tif`, `in1.tif`, `points.geojson`), and 2975
  non-output params have no default at all.
- `examples` have `{name, args, description}`; arg value types: string 1438, number 469, boolean 128,
  array 78, null 10, object 2. No example arg key is outside its manifest's params, but 95 required
  params are missing from the examples of their own tool (e.g. `average_flowpath_slope:dem`,
  `basins:d8_pntr`, `create_colour_composite:input`, `d8_flow_accum:input`, `burn_streams_at_roads`
  dem/roads/streams/road_width), and 67 examples pass arrays (shape not specified by schema).
- JS intercept oddity: `listManifests()` mutates the native `pmtiles_extract` manifest by pushing
  `url` and `bbox_crs`, setting `source:"geolibre"` and making `input.required=false`
  (`tools.mjs:207-247`). The other four intercepts either have a JS-only manifest or, for
  `download_osm_vector`, keep the native manifest.

### 2.3 Does the metadata suffice to validate argv generically?

No — it validates **names and coarse types**, not the grammar that reaches the guest. Evidence from
the probes:

| Behaviour | Probe result |
|---|---|
| Unknown flag | `abs --input=… --output=… --bogus=1` → `exitCode 0`, normal file (silently ignored); typo `--out=` also ignored |
| Missing required | `abs` with no args → `exitCode 1`, `["validation error: missing required string parameter 'input'"]` |
| Positional arg | `abs /work/a.tif` → missing-required validation error; only `--k=v` and `--k v` work |
| Bool | `buffer_vector --dissolve=maybe` and `--dissolve=0` → treated as `false`; `--dissolve=true` vs `--dissolve=false` change feature count (1 vs 2); bare `--dissolve` = true |
| Enum | `reproject_raster --method=banana` → `exitCode 0` with normal output (invalid value accepted); scalar validation does fire: `--epsg=absurd` → `exitCode 1`, `"validation error: missing or invalid required parameter 'epsg' (a positive EPSG code)"` |
| Prose-only aliases | `accumulation_curvature --zfactor=2 --log=false` and `--z_factor=1 --log_transform=false` both succeed; the manifest param names are `z_factor`/`log_transform`, and `alias` appears only in descriptions for 114 params |
| Multi-input | `average_overlay` comma list averages both inputs (mean 3.5); repeated `--input_rasters` flags silently use only the last (mean 2). `cell_statistics` comma list succeeds; repeated flags fail `"validation error: need at least 2 layers (bands across inputs), got 1"`. `combine` one input fails `"validation error: parameter 'inputs' must list at least 2 comma-separated rasters"` |
| Output extension | enforced by the guest, per dataset kind: `raster_summary_stats --output=/work/x.tif` → `exitCode 1` `"validation error: output must be a .json or .csv path"`; `abs --output=/work/x.json` → `exitCode 1`, `unsupported output path: unknown raster format: .json` |
| Required output | only 177 output params are required; omitting the other optional outputs is accepted and writes nothing reachable (`abs <input> ` → `exitCode 0`, `files {}`, stdout JSON `{"path":"memory://raster/1"}`) |

Consequences for a generic validator: it can check required flags, scalar integer/float, enum
membership and output-kind presence, but the guest is **less strict** (unknown flags, invalid enums,
invalid bools) and **less uniform** (aliases, comma lists, per-tool minimum counts) than the manifest
describes. A pre-flight validator would reject inputs the guest accepts or accept inputs the guest
reinterprets; `defaults`/`examples` cannot be trusted as defaults or test vectors. The 3 JS manifests
use `{type:"string"}` for all string params (including `output`), so a validator must handle both
schema dialects.

## 3. How a worker calls the runner and harvests outputs

Public API (`tools.d.ts:1-151`):

```ts
interface ToolResult { exitCode: number; stdout: string[]; files: Record<string, Uint8Array>; }
interface RunToolOptions { args?: string[]; input?: Record<string, Uint8Array | ArrayBuffer | string>; }
runTool(tool: string, opts?: RunToolOptions): Promise<ToolResult>
```

`runTool` dispatches five ids to JS handlers and everything else to
`exec([tool, ...args], input)` (`tools.mjs:250-258`): `download_osm_vector` (`tools.mjs:349-393`),
`extract_cog_subset` (`:478`), `extract_wms_subset` (`:502`), `extract_xyz_tile_subset` (`:531`),
`pmtiles_extract` (`:566`). Intercept handlers use their own flag parser `parseFlagArgs`
(`tools.mjs:425-443`) accepting `--k=v`, `--k v`, and bare boolean flags; they parse bbox, optional
numbers/EPSG and output keys with real `Error` throws (unlike the WASI path).

`exec` internals (`tools.mjs:145-190`):

- Input map keys are flat filenames placed at the root of a `PreopenDirectory("/work", contents)`
  (`tools.mjs:151`); keys containing `/` do not work as subdirectory paths — `{"sub/a.tif"}` with
  `--input=/work/sub/a.tif` fails with `execution error: failed reading input raster: GeoTIFF read
  error: I/O error: No such file or directory (os error 44)`.
- `argv[0]` is `"geolibre"`, then tool id, then args (`tools.mjs:159`). Each call instantiates a fresh
  WASI module; `wasi.start` is synchronous (`tools.mjs:160-169`). `WASIProcExit` becomes `exitCode`;
  any other error is rethrown as `Error("<tool> crashed: <message>\n<last 12 stdout lines>")`
  (`tools.mjs:138-143, 169`).
- stdout and stderr share one array (`ConsoleStdout.lineBuffered` on fds 1 and 2,
  `tools.mjs:154-156`), so progress lines precede payload lines. `print_geotiff_tags` returns
  `{"report":"..."}` on stdout; `raster_summary_stats` without `--output` returns a double-encoded
  JSON string inside `report` (`{"report":"{\"count\":1024,...}"}`); with `--output=/work/s.json` it
  writes 70 B and stdout is `{"path":"/work/s.json","report":"…"}`.
- Harvest walks `/work` recursively and returns every non-directory entry as
  `files[relPath] = Uint8Array` (relative, `/` separators), **except top-level entries whose names
  were in `input`** (`tools.mjs:175-186`, condition at `:180`). Subdirectory outputs survive
  (`raster_to_tiles` → `tiles/{z}/{x}/{y}.png`; `--output=/work/sub/o.tif` → key `sub/o.tif`).
- Output path rules: output directories are created by the guest (`--output=/work/sub/o.tif` works),
  but a path outside `/work` fails (`--output=/tmp/o.tif` → `"execution error: failed creating output
  directory: No such file or directory (os error 44)"`).
- `input` values may be `Uint8Array`/`ArrayBuffer` or an `http(s)` URL string; strings are fetched
  **whole** with `fetch` before the guest runs (`materializeInput`, `tools.mjs:124-136`). Only the
  private intercept helpers do HTTP Range reads (`fetchRange`, `tools.mjs:686`); a non-206 response
  fails with `"server must support HTTP range requests (expected 206, got <status>)"`
  (`research/geolibre-tool-inventory.md` §5). `runTool` exposes no `AbortSignal` or progress hook.
- Errors are two different channels: non-zero exits are normal results (`{exitCode: 1, stdout:
  [message], files:{}}`); guest traps throw `Error`; intercept handlers throw real `Error`s (e.g.
  `--bbox must be ordered as minX,minY,maxX,maxY`, `--bbox_crs must be a positive EPSG code`); the
  library and wasi-shim can throw bare strings (repo boundary wraps these in `toCtxError`,
  `docs/ctx-api.md:472-500`).
- JS extract output keys: `outputKey` defaults to `subset.tif` (`tools.mjs:472-476`), `pmtilesOutputKey`
  defaults to `extract.pmtiles` (`tools.mjs:664-668`); intercept success stdout is
  `JSON.stringify({ output: "/work/<key>", bytes: n })`.

## 4. Behaviour classes a generic runner must survive

These are verified on the sample tools named; counts come from the 1066-manifest scan. The suite was
not exhaustively executed.

| Class | Count / ids | Observed behaviour | Generic-runner consequence |
|---|---|---|---|
| File output, output optional | 873 tools (417 raster-only) | Omitting optional output returns `exitCode 0`, `files: {}`; adding output produces file | Must inject/know output param or classify empty harvest; `exitCode 0` alone is not success |
| Output required | 177 output params (e.g. `buffer_vector`, `add_field`, `raster_to_tiles`) | Guest rejects missing required flag | Required-name pre-flight can catch these |
| In-place | `inplace_add/divide/multiply/subtract` | `--input1`/`--input2` rewrite `/work/<input>`; harvest excludes input name (`tools.mjs:180`) → `exitCode 0`, `files: {}`; `--output` is silently ignored; stdout reports `"path":"/work/a.tif"` | Result unreachable through `runTool`; host cannot recover mutated bytes from its result |
| Overwrite input | any tool given `--input=/work/a.tif --output=/work/a.tif` | Guest succeeds, harvest skips the input name → `exitCode 0`, `files: {}` | Output-key collision with an input silently loses the result |
| Stdout/table only | 10 native no-output-kind tools (e.g. `print_geotiff_tags`, `estimate_variogram`, `wilcoxon_signed_rank_test`), plus optional-output tools run without output (e.g. `raster_summary_stats`, `band_collection_statistics`) | `exitCode 0`, `files: {}`, data on stdout; mixed progress lines; nested/double-encoded JSON reports | Need stdout parsing/heuristics or per-tool result interpretation; stdout is not JSON |
| Multi-input | 85 `cardinality:"multiple"` params across 81 tools | comma-joined works for `average_overlay`/`cell_statistics`/`band_collection_statistics`; repeated flags: last-wins on `average_overlay`, error on `cell_statistics`; `combine` requires ≥2 | Caller cannot rely on one generic array encoding |
| Multi-output | e.g. `change_vector_analysis` → `magnitude_output`, `direction_output` | Both files harvested; stdout JSON references both | Result interpreter must return all files, not assume one |
| Output directory tree | `raster_to_tiles`, `split_raster`, `split_by_features`, `split_by_attributes`, `features_to_gtfs` (inventory §7) | Param names include `output_dir`/`output_directory`/`output_prefix`; nested keys survive harvest (`tools.mjs:175-186`) | No single file contract; keys are relative paths |
| JS-only extract | `extract_cog_subset`, `extract_wms_subset`, `extract_xyz_tile_subset` | JS manifests use `{type:"string"}`; intercept uses legacy flag parsing and writes `subset.tif` by default; needs library wasm (`initLibrary`) | Different schema dialect and runtime dependency; legacy encodings not covered by `kind`/`io_role` |
| JS-intercepted native tools | `pmtiles_extract`, `download_osm_vector` | `pmtiles_extract` manifest is augmented at runtime with `url`/`bbox_crs`; OSM handler POSTs Overpass itself and then calls native `download_osm_vector` (`tools.mjs:392`) | Manifest seen by host differs from the CLI's native manifest; network path is JS-controlled |
| Input URL | any `input` string matching `^https?://` | Fetched whole before run (`tools.mjs:124-136`), no range/cancel; intercepts range-fetch instead | Network opt-out is not opt-in; a runner boundary must decide/guard fetch policy |

## 5. Output size and memory implications

- **No package-level memory or output cap.** The CLI wasm is compiled with no declared maximum
  (wasm32 ceiling 4 GiB; minimum 105 pages for CLI, 61 for library); the only way to stop a runaway
  call is terminating the worker. Repo already records that tool output is not memory-budgeted
  (`docs/ctx-api.md:296-298`); §9 budgets `RasterHandle`s/`CogBytes`, not tool `files`.
- **Measured memory** on `abs` with uniform f32 COG: 256² input/output 3,477 B each, 117 ms; 1024²
  26,161 B each, 156 ms; 2048² 106,141 B each, 585 ms, RSS 186.2→249.4 MB (+63 MB for ~16.8 MB raw
  input + ~16.8 MB raw output). Each fresh WASI instance starts with its own linear memory, but
  inputs and harvested files are copied into/out of JS memory, so a call's peak is roughly input bytes
  + output bytes + wasm overhead; the limit is the worker heap, not the package.
- **Amplification paths.** 43 tools have a raster output and no raster input (e.g.
  `generate_trend_raster`, `composite_bands`, `combine`, `lidar_*` interpolation, `landtrendr`,
  `analyze_changes_ccdc`), so output size is determined by scalar params/other inputs and can be far
  larger than the request. Conversely `input` URL strings download the complete file regardless of
  tool need; only COG/WMS/XYZ/PMTiles intercepts range-read.
- **Metadata cost:** `listManifests()` takes 5–6.9 s, peaks ~151 MB RSS, and emits 2.12 MB JSON — too
  slow/expensive to call per invocation; cache the parsed catalogue. `listTools()` alone is 30–52 ms
  and returns ids without metadata.
- **Per-call fixed cost:** fresh instantiation of the 23.9 MB CLI module happens at `initTools` once
  (module cached), but each `runTool` call instantiates a fresh WASI instance and re-runs `exec`
  (input copy, `/work` setup, harvest). No streaming of files into/out of the guest; whole
  inputs and whole outputs are materialised.
- **Concurrency:** nothing in `tools.mjs` serialises calls, but each call is synchronous inside
  `wasi.start`; running several in one worker blocks that worker, and a hung tool can only be stopped
  by worker termination (same constraint as plugins, `research/wasi-plugin-contract.md`,
  `docs/ctx-api.md:295-300`).

## 6. Recommended runner boundary shape (for #76 to turn into a contract)

Keep the package adapter minimal and separate the policy seams. The shape that fits the evidence is:

```ts
// Seam A — package adapter: no policy, owns wasm loading + raw invocation.
interface ToolRuntime {
  init(cliWasm: URL | Response | BufferSource): Promise<void>; // explicit in Node
  listIds(): Promise<string[]>;
  listManifests(): Promise<ToolManifest[]>;                    // cache by caller
  invoke(id: string, argv: string[], inputs: Record<string, Uint8Array>): Promise<ToolOutcome>;
}
interface ToolOutcome {
  exitCode: number;                 // non-zero is a result, not a throw
  stdout: string[];                 // merged stdout+stderr, raw lines
  files: Record<string, Uint8Array>; // recursive /work harvest, minus top-level inputs
  trap?: string;                    // only if the adapter converts thrown traps
}

// Seam B — catalogue: cache listManifests, index by id; expose schema only as hints.
// Seam C — invocation policy (#76): allowed ids, params→argv encoding, output injection,
//            collision/overwrite guard, input filename flattening, fetch policy.
// Seam D — result interpretation (#76): success classification (EMPTY_RESULT vs text-only vs
//            stdout payload), tree handling, byte/size budget, per-call timeout via worker kill.
```

Why this boundary:

- **Invocation stays argv-based** because the package is argv-based; structured params are a layer
  above, not something the manifest can enforce. Keeping raw argv in Seam A means #76 can choose how
  much to validate/translate without rewriting the wasm wrapper.
- **Output policy lives above the package** because `runTool` cannot represent in-place changes or
  overwrite-input outputs, and cannot guarantee a file for 873 all-optional tools; Seam D can inject
  an explicit output flag, detect empty harvests, or restrict the allowlist using manifest metadata.
- **Errors and stdout stay raw at Seam A** (exit code, merged stdout, trap) so Seam D can apply the
  repo's `toCtxError` mapping (`TOOL_FAILED` for non-zero, `PLUGIN_TRAP` for trap,
  `EMPTY_RESULT` for missing output) without the adapter losing the guest's text.
- **Timeout/cancel sits at worker level**, not inside `runTool`, because `wasi.start` is synchronous
  and the package has no abort API; a fresh worker per run (as the plugin path does) is the only
  reliable kill.
- **Catalogue is a persistent/cached seam**: `listManifests` is a 5–6.9 s / 2.12 MB call and the
  manifests are static per package version; caching is required for any UI that opens more than once.
- **Runtime source injection** is required for Node/tests and useful for the vendored asset path
  (`public/vendor/geolibre-wasm-<version>/`, `docs/ctx-api.md:302`).

This is a boundary shape, not a contract: allowlist vs 1066 ids, default output naming/injection,
whether to reject unknown flags, and result typing are decisions for #76.

## 7. Unknowns for the grilling ticket (#76)

1. **Caller input encoding:** raw CLI argv (caller owns the grammar) vs structured params mapped from
   manifests — if structured, how arrays map to comma lists vs repeated flags, how booleans are
   parsed/validated (guest silently coerces invalid to false), and whether prose-only aliases are
   supported or rejected.
2. **Allowlist vs full surface:** if all 1066 ids are callable, what prevents the silent-success
   paths (optional outputs, in-place, text-only) from looking like success, and whether unknown flags
   and invalid enums are rejected before the guest (`validation error: ...` text is free-form).
3. **Output policy:** when to inject `--output` and what name/extension; how to handle `output_dir`
   trees, multi-output tools, overwrite-input collisions, and the four in-place tools whose results
   `runTool` drops.
4. **Empty/ambiguous results:** is `exitCode 0, files:{}` ever valid? Which stdout/table tools are
   accepted as legitimate results, and how is `stdout` parsed given progress lines, nested JSON
   reports, and double-encoded `report` strings?
5. **Resource limits:** input/output byte caps, memory budget enforcement around the worker (package
   has no cap; 4 GiB wasm32 ceiling), output amplification tools (43 raster-output/no-raster-input),
   and whether a per-call timeout kills/replaces the worker.
6. **Network policy:** whether URL `input` strings (whole-file fetch) are allowed, whether only the
   range-reading intercepts are allowed, CORS/Range requirements (`206`), and how `fetchOptions`
   exposed by library exports relate to `runTool`'s flag-only intercepts.
7. **JS intercept dependency:** loading `geolibre_wasm_bg.wasm` (6.8 MB) for `extract_*` /
   `pmtiles_extract` / `download_osm_vector`; whether the manifest augmentation for
   `pmtiles_extract` (runtime-added `url`/`bbox_crs`, `input.required=false`) is accepted as the
   canonical schema, and whether direct library exports are preferred over the intercepts.
8. **Catalogue UX:** caching/latency strategy for 5–6.9 s `listManifests` (ids-only `listTools` is
   30–52 ms), where the cache lives, and whether all 1066 tools are browsable even if only a subset
   is runnable.
9. **Validation strictness:** manifests describe coarse types but the guest ignores unknown flags,
   invalid enums and invalid bools; #76 must decide whether the host validates strictly (and risks
   rejecting working invocations) or passes through (and cannot distinguish a typo from a valid call).
10. **Coverage gap:** only samples of each family were executed (`abs`, `accumulation_curvature`,
    `average_overlay`, `cell_statistics`, `band_collection_statistics`, `print_geotiff_tags`,
    `raster_summary_stats`, `buffer_vector`, `change_vector_analysis`, `reproject_raster`,
    `combine`, `raster_to_tiles`, `inplace_add`, plus metadata scan of all 1066); per-tool behaviour
    for the remaining ~1050 ids is inferred from manifests, not verified.
