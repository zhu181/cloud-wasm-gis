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
A prebuilt WASI module shipped with the analysis kernel, addressed by id and invoked through `ctx.run(toolId, { args, input })`. Unqualified, "tool" always means this; the agent-facing sense is **Agent tool**.
_Avoid_: function, plugin, operator

**Plugin**:
A user-supplied WASI `.wasm` module invoked through `ctx.plugin(bytes, input)`, mounted at `/work`, and written by someone other than the kernel's authors.
_Avoid_: extension, addon, tool

**Work directory** (`/work`):
The in-memory filesystem root a tool or plugin sees; inputs are mounted by filename and outputs are read back from the returned `files`.
_Avoid_: scratch dir, temp dir, sandbox

**Run**:
One execution of a script in the worker, from start to settle or cancel — from the Run button, the Explorer, a Job resume, or an **Agent tool**; the transport does not change what a Run is.
_Avoid_: job, task, session

**Job**:
An openEO batch computation on a cloud backend, with its own lifecycle (`createJob` → `startJob` → `monitorJob` → results), distinct from a Run.
_Avoid_: run, task

**Agent**:
The AI client that calls the page's agent tools — ChatGPT Desktop's built-in browser, a browser agent, or a CLI MCP client reached through the local relay. Not our code; the page is the server.
_Avoid_: bot, assistant, LLM (a model is not a caller)

**Agent tool**:
A JavaScript function the page registers with `document.modelContext` (WebMCP), described by JSON Schema and executed **in the page**, which forwards a Run to the worker. Only ever written in full.
_Avoid_: action, capability, function, unqualified "tool"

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

**Explorer**:
The form in the left column that turns a date range, a cloud-cover bound and the drawn AOI into a generated `ctx.stac.search` script and runs it. It has no data path of its own: what it runs is what the console shows.
_Avoid_: browser, catalogue, wizard

**Panel**:
A collapsible section of the left column (Scenes, Layers, Plugins, Explorer, Worker, Console). Panels scroll under a fixed editor; they never push it off-screen.
_Avoid_: card, widget, accordion

**Basemap**:
The background raster under every layer. The default is AMap imagery, chosen for reachability from mainland China without a key (ADR-0013); switching it is a visibility flip, so overlays survive.
_Avoid_: background, tiles, map style

**Datum offset**:
The few hundred metres by which GCJ-02 basemap pixels sit from WGS84 coordinates. It is a presentation offset only — layer geometry and every `ctx` number stay WGS84 — and it is stated in the map toolbar whenever such a basemap is selected (ADR-0013).
_Avoid_: shift, skew, inaccuracy

**Script scope**:
The `new Function` scope in which a script runs, with dangerous globals shadowed. It is an ergonomics boundary, not a security boundary.
_Avoid_: sandbox

**Milestone**:
A delivery gate: M1 star chain, M2 custom WASI plugin, M3 openEO job. A later milestone is only specified once its predecessor proves out.
_Avoid_: phase, sprint, stage

**Plan**:
What `ctx.ai.writeTask` returns inside `AiResult.plan`: a title and up to eight ordered steps, each naming a **Tool** by id with args, never a URL. A Plan is executed only through the script a user reads and inserts; nothing model-generated reaches the evaluator directly.
_Avoid_: recipe, pipeline, workflow

**Envelope**:
The model's answer as it arrived, between `BEGIN_GIS_PLAN_V1` / `END_GIS_PLAN_V1` and returned verbatim as `AiResult.envelope`. Plain JSON, not base64, so the Diff tab shows what the model actually wrote — including the malformed output a reader needs to see.
_Avoid_: payload, response, blob

**Naked plan**:
The plan the app builds with no model at all — deterministic, same shape, always present as `AiResult.naked`. It is what makes the feature usable with AI switched off, and what the E2E test runs.
_Avoid_: fallback, default plan, stub (a fallback that looks like a model is a lie)

**Consent gate**:
The main-side decision before any model call: disabled → not-configured → insecure-origin → no-consent, in that order. It answers as data (`AiResult.reason`), never as a throw, and no key exists outside the **Thin backend**.
_Avoid_: auth, permission check, feature flag

## Collection

A catalogue's dataset entry (Earth Search's `sentinel-2-l2a`, CDSE openEO's
`SENTINEL2_L2A`). The **Explorer** reads collection *listings* in the page
(ADR-0014) and only ever uses the id it picked — as `collections: ["…"]` in a
STAC script or as `load_collection.id` in an openEO one. Items are still
fetched by the worker; ids are not translated between the two catalogues, since
their spellings differ and a wrong translation fails silently as "no scenes".
## Job

An openEO batch job on CDSE, identified by its server-side id (`j-…`), not by
the `JobHandle` that reached it — the handle dies with the Worker, the id does
not (ADR-0015). The shell stores `{ id, title, submittedAt }` so the **Jobs**
panel can offer a **resume**: `ctx.openeo.job(id)` plus the status → result →
layer tail. Resuming never submits; submitting is the only step that spends
credits. A stored id is not a credential — the token is still memory-only.
_Avoid_: task, run, handle (for the stored thing)
## AI-assisted run

A run whose plan came from the model: the worker was answered via `ai:response`, so its `result`
carries `aiUsed: true` and every layer it draws afterwards carries `ai: true`. The rail says it in
one sentence and the Layer panel shows an `ai` badge. _Avoid_: generated, auto, smart — the claim is
narrow, "a model wrote this plan", not "this output is better".
