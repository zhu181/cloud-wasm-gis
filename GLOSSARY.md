# cloud-wasm-gis

A browser-only GIS prototype: STAC search, direct COG access, local WASM analysis, and openEO cloud analysis, all in one static page with no *required* backend and no API key (ADR-0011 defines an optional thin backend accelerator).

## Language

**Script**:
The JS/TS source the user writes in the editor and runs in the worker, with `ctx` as its only injected global.
_Avoid_: pipeline, workflow, job (a job is openEO's unit, not ours)

**ctx**:
The single API object injected into a script, grouped three ways: data discovery, analysis execution, map write-back.
_Avoid_: API, SDK, runtime

**Tool**:
A prebuilt WASI module shipped with the analysis kernel, addressed by id and invoked through `ctx.run(toolId, { args, input })`.
_Avoid_: function, plugin, operator

**Plugin**:
A user-supplied WASI `.wasm` module invoked through `ctx.plugin(bytes, input)`, mounted at `/work`, and written by someone other than the kernel's authors.
_Avoid_: extension, addon, tool

**Work directory** (`/work`):
The in-memory filesystem root a tool or plugin sees; inputs are mounted by filename and outputs are read back from the returned `files`.
_Avoid_: scratch dir, temp dir, sandbox

**Run**:
One execution of a script in the worker, from start to settle or cancel.
_Avoid_: job, task, session

**Job**:
An openEO batch computation on a cloud backend, with its own lifecycle (`createJob` → `startJob` → `monitorJob` → results), distinct from a Run.
_Avoid_: run, task

**STAC Item**:
The universal unit of data and result: what `ctx.stac` returns, what `ctx.run` and `ctx.openeo` normalise to, and what `ctx.map.addLayer` accepts.
_Avoid_: record, feature, asset (an asset is a file inside an Item)

**COG**:
Cloud-optimised GeoTIFF, the first version's raster format in and out.
_Avoid_: tif, GeoTIFF (when the layout matters)

**Thin backend**:
The optional accelerator from ADR-0011 (#16): an authorless S3-family byte proxy and a stateless device-flow broker behind same-origin `/api/*`, Workers-shaped and discovered via runtime `config.json`. Never required; its absence is a tested path; it unlocks no browser OAuth on CDSE.
_Avoid_: server, API gateway, sidecar (implies required)

**Signed asset URL**:
A Planetary Computer asset URL carrying a time-limited SAS token from the signing endpoint, refreshed against `msft:expiry`.
_Avoid_: signed link, auth URL

**Star chain**:
The M1 path that proves the prototype: draw a bbox → search Sentinel-2 → fetch COG → compute NDVI → render.
_Avoid_: demo, happy path, golden path

**Script scope**:
The `new Function` scope in which a script runs, with dangerous globals shadowed. It is an ergonomics boundary, not a security boundary.
_Avoid_: sandbox

**Milestone**:
A delivery gate: M1 star chain, M2 custom WASI plugin, M3 openEO job. A later milestone is only specified once its predecessor proves out.
_Avoid_: phase, sprint, stage
