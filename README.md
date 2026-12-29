# Cloud WASM GIS

A single browser page that turns a bbox into a Sentinel-2 scene, runs geospatial work in
WebAssembly, and renders the result on the GPU — no backend, no API key.

![deploy](https://github.com/zhu181/cloud-wasm-gis/actions/workflows/deploy.yml/badge.svg?branch=main)

[Open the live page](https://gis.zhu12345.us.ci/) · [Source](https://github.com/zhu181/cloud-wasm-gis) ·
[API](https://github.com/zhu181/cloud-wasm-gis/blob/main/docs/ctx-api.md) · [References](#references)

![Star chain: NDVI over a drawn AOI](docs/images/star-chain.jpg)

*1440×900 viewport, captured at commit `f417d94`: the star chain finished — an NDVI window painted
over the AOI box drawn on the map, the run rail reporting 8 scenes and one layer, and the header's
proposition with its GitHub · API · References row.*

## What it does

Four steps, all in the page: draw a box → search STAC for a Sentinel-2 scene → read a COG window and
run the analysis in WebAssembly → paint the result on the GPU. There is no server of our own in the
path and no API key to obtain.

Planning lives in [`docs/design/frontend-gis-prototype.md`](docs/design/frontend-gis-prototype.md);
decisions live in [`docs/adr/`](docs/adr/); the prototype's contract is
[`docs/ctx-api.md`](docs/ctx-api.md).

## Try it in three steps

1. **Open** [the live page](https://gis.zhu12345.us.ci/). It is one Cloudflare origin serving `dist/`
   and forwarding `/api/*` to the backend over a service binding, so the page calls `/api/health`
   same-origin and there is no `BACKEND_URL` to set
   ([ADR-0018](docs/adr/0018-one-origin-on-cloudflare-workers.md)).
2. **Draw a box** on the map, or use the **Explorer** panel — dates, cloud cover, scene limit, and a
   **collection browser** that lists Earth Search's 9 collections and openEO's 138 straight from the
   catalogues ([ADR-0014](docs/adr/0014-collections-read-by-the-shell.md)); a pick becomes
   `collections: ["…"]` in the generated search, so the console still shows exactly what ran. Then
   pick a Sentinel-2 scene from the STAC results.
3. **Press Run** and read the run rail: the sample script searches Earth Search, reads a 512 px
   window of the red and nir COG bands with HTTP range requests, computes NDVI in the worker and
   paints the result as a PNG layer — then the layer appears in the Layers row on the map.

## Examples

The **Examples** panel in the left column lists four runnable projects. Each is a real `.cwgp` file,
not copy-paste: opening one imports it through the same reader a user's exported file takes, so the
gallery exercises the project format every time it is used. They are checked into `public/examples/`
and executed by `tests/examples.spec.ts` in CI.

| Example | What it shows | Account |
| --- | --- | --- |
| **COG windows → NDVI → layer** | The star chain: search, range reads, NDVI in JS, a palette layer | none |
| **Raster math in the kernel** | `raster_calculator` over windowed COGs, back on the map as a COG layer | none |
| **A CDSE batch job** | `ctx.openeo.submit` → poll → result; work that outlives the tab | CDSE token |
| **Run your own plugin** | A wasm32-wasip1 module you built from `examples/plugin-template/` | none |

The example scripts live in [`src/gallery.ts`](src/gallery.ts); the project files are generated from
them by `scripts/generate-examples.mjs` (run by `prebuild`/`pretest`). Editing an example means editing
that file, never the zip.

## The `ctx` reference

The script-facing API is [`docs/ctx-api.md`](docs/ctx-api.md). It is single-sourced: the in-app
`get_ctx_api` tool serves the same file, and `scripts/check-docs.mjs` fails CI if the `ctx.d.ts`
declarations and the doc's `##` sections drift apart. The Tool catalogue (all 1066 ids) is generated
from the manifests by `scripts/generate-tool-catalogue.mjs` and feeds the editor's completions, the
Catalogue panel, and `get_ctx_api`'s tools section.

## Tutorials

- **The star chain, line by line** — [`docs/ctx-api.md` §3](docs/ctx-api.md) (`ctx.raster`) and
  [§3b](docs/ctx-api.md) (`ctx.map`).
- **Projects** — the `.cwgp` format, `schemaVersion` and the three restore verdicts (`restored` /
  `re-derived` / `gone`) are pinned by #78/#79 in [`docs/adr/`](docs/adr/); the code is
  [`src/project/`](src/project/). Export writes a zip of `manifest.json` + `blobs/<layerId>`; import
  reads it, and a blob the manifest names but the file lacks restores as `gone` rather than failing.
- **Writing a plugin** — [`docs/plugin-authoring.md`](docs/plugin-authoring.md), with
  [`examples/plugin-template/`](examples/plugin-template/).
- **Agent note** — the in-app assistant calls `run_script` and `get_ctx_api`; the surfaces it can
  reach are the ones `ctx` documents, and nothing else.


## What works

**M1 — the star chain (no account, no key).** The chain in step 3 above. `tests/star-chain.spec.ts`
is the same chain under Playwright; it prints the run→layer duration on every run (budget: 2 s, §2 of
the acceptance doc — measured, not gated, while the only available link is 18× short of the reference
network: [ADR-0012](docs/adr/0012-budget-is-measured-not-gated.md)).

**M2 — two local wasm surfaces.** `ctx.run` exposes an allowlist of five geolibre-wasm tools
behind `listTools`, `tool` and `rasterCalculator`, loaded lazily so the first page view pays
nothing.
`ctx.plugin` runs a wasm32-wasip1 module you drop in with "Add .wasm", mounting `/work`, returning
exit code, stdout and output files as assets on a `processed_by: "plugin"` STAC Item; a plugin that
never returns is killed by replacing the worker (30 s budget) while layers already acked stay on the
map.

**M3 — openEO on CDSE.** There is no browser-only OAuth on CDSE (ADR-0010), so the page logs in by
pasting a token obtained from a terminal device-code grant — one command,
`node scripts/openeo-token.mjs`, which prints the approval URL, waits, and prints the token
([`docs/openeo-device-login.md`](docs/openeo-device-login.md)). `ctx.openeo` then lists collections
and runs a batch job: `submit`, then `status`/`logs`/`result`/`cancel` on the handle. Result rasters
come back as a STAC Item whose asset is a *striped* GTiff — `ctx.raster.load` fetches it whole and
`ctx.raster.window(bytes, …)` decodes it (the COG reader refuses untiled files, so the geolibre
reader takes over) — or, when a backend is configured, `ctx.raster.window(item, …)` reads it by
range through the proxy below. The chain was verified end to end against CDSE (a `SENTINEL2_L2A`
NDVI job finished in 164 s and painted); rerun it with
`OPENEO_ACCESS_TOKEN=$(node scripts/openeo-token.mjs --quiet) npx vp exec playwright test
tests/openeo-chain.spec.ts`. The spec skips without a token.

A submitted job's id outlives the tab ([ADR-0015](docs/adr/0015-job-ids-outlive-the-tab.md)): the
Jobs panel lists what this browser submitted, and **Load script** writes a resume script —
`ctx.openeo.job(id)` and the same status → result → layer tail — without ever creating a second job.
The token is still memory-only, so a resume needs a fresh paste; nothing polls in the background.

**Agent tools (optional, no UI).** The page registers three
[WebMCP](https://webmachinelearning.github.io/webmcp/) tools — `run_script`, `get_ctx_api` and
`get_artifact` — so a browser agent can drive the same chain the Run button drives: a tool call is a
Run in the same worker, one at a time, cancellable, and returns the logs, the STAC items, the layer
ids and the downloadable artifacts it produced
([ADR-0017](docs/adr/0017-the-page-registers-webmcp-agent-tools.md)). Nothing is added to the
interface: no chat box, no prompt handling — that is the design's first exclusion. Native WebMCP
wins; `@w3c/webmcp-polyfill` covers browsers without it, and neither exists on a plain-http LAN
origin (localhost is a secure context, an IP address is not). A CLI client can reach the page through
a loopback relay, see [`src/agent/README.md`](src/agent/README.md).

## How it works

The page is a shell and one long-lived Web Worker
([ADR-0004](docs/adr/0004-single-long-lived-worker.md)): the shell owns the map, the editor and the
layer registry, the worker owns every script and the wasm memory, and `ctx` is the only contract
between them ([`docs/ctx-api.md`](docs/ctx-api.md), message protocol in
[`docs/worker-protocol.md`](docs/worker-protocol.md)). geolibre-wasm is the analysis kernel
([ADR-0002](docs/adr/0002-geolibre-wasm-as-analysis-kernel.md)), and a STAC Item is the universal
result, local and cloud alike
([ADR-0005](docs/adr/0005-stac-item-as-the-universal-result.md)).

Layers come in two shapes: an image becomes a PNG painted as a MapLibre image source, and COG bytes
go to a deck.gl `COGLayer`, which tiles them from the file's own georeferencing. COG bytes — from
`ctx.raster.load(...).data` or a plugin output file — take that second path directly.

**Optional thin backend.** `server/backend.ts` is a Workers-shaped handler with an authorless byte
proxy (`/api/fetch`, for CDSE assets whose CORS headers block range reads) and a stateless
device-flow broker (`/api/device/*`, removes the terminal step). It is never required: without it the
page degrades to the paste box and the whole-file read path, and the smoke test asserts exactly that.
The deployed backend is reached through the site Worker's `BACKEND` service binding; its custom
domain is a temporary diagnostic surface, not a second frontend origin, and is detached once the site
is verified. Locally: drop an untracked `public/config.json` with
`{"backendUrl": "http://localhost:5173"}` and run `vp dev`. To host: `npm run backend:dry-run`
bundles it, and Cloudflare **Workers Builds** deploys it on push once the repo is connected
([`docs/thin-backend.md`](docs/thin-backend.md) §5) — no API token in the repo.

## Status and limits

**M1, M2 and M3 shipped** — the three milestone chains run in the page. What is still open is proof,
not code: the two manual gates in [`docs/acceptance.md`](docs/acceptance.md) §3/§4 that need a human
with a CDSE token, and the §2 budget, deferred on the record by
[ADR-0012](docs/adr/0012-budget-is-measured-not-gated.md). This is a technical feasibility
prototype, not a productised app
([the design doc](docs/design/frontend-gis-prototype.md) §1.1).

The page and its optional backend now target one Cloudflare origin, `https://gis.zhu12345.us.ci/`
([ADR-0018](docs/adr/0018-one-origin-on-cloudflare-workers.md)): the site Worker serves `dist/` and
forwards `/api/*` to the backend over a service binding, so the page calls `/api/health` same-origin
and there is no `BACKEND_URL` to set. The old `*.workers.dev` hostnames and GitHub Pages have been
retired; the service binding is the backend's only public path.

## References

**Specs**

- STAC — https://stacspec.org/
- Cloud-Optimized GeoTIFF — https://cogeo.org/
- openEO API 1.2.0 — https://api.openeo.org/1.2.0/
- WebMCP — https://webmachinelearning.github.io/webmcp/

**Data**

- Earth Search by Element 84 — https://element84.com/earth-search/
- Copernicus Data Space Ecosystem — https://dataspace.copernicus.eu/

**Software**

- MapLibre GL JS — https://maplibre.org/maplibre-gl-js/docs/
- deck.gl — https://deck.gl/
- geolibre — https://github.com/opengeos/geolibre-rust

**In this repo**

- Decisions — [`docs/adr/`](docs/adr/) (0001 map engine through 0019 artifacts are the layers' own
  bytes; every claim above cites its number).
- Docs — [`docs/ctx-api.md`](docs/ctx-api.md) the `ctx` contract ·
  [`docs/worker-protocol.md`](docs/worker-protocol.md) page ↔ worker messages ·
  [`docs/acceptance.md`](docs/acceptance.md) acceptance checklist and evidence log ·
  [`docs/thin-backend.md`](docs/thin-backend.md) the optional backend ·
  [`docs/openeo-device-login.md`](docs/openeo-device-login.md) the M3 login ·
  [`docs/plugin-authoring.md`](docs/plugin-authoring.md) writing a `.wasm` plugin
  ([`examples/plugin-template/`](examples/plugin-template/)) ·
  [`docs/design/`](docs/design/) the design set (prototype, run rail, AI integration).
- Glossary — [`GLOSSARY.md`](GLOSSARY.md), the shared vocabulary the docs and the code use.

## Commands

Everything goes through Vite+ (`vp`), per [ADR-0008](docs/adr/0008-vite-plus-as-the-toolchain.md).
A direct `vite`, `vitest`, or `eslint` invocation is a defect.

```bash
vp install            # install deps (npm under the hood)
vp dev                # dev server at http://localhost:5173/
vp build              # typecheck + production build into dist/
vp check              # format + lint + types — the single gate
vp check --fix        # same, writing fixes
vp test               # Vitest (unit: worker runner, protocol, client)
npm run build && npm run test:e2e  # Playwright against the built artifact (PLAYWRIGHT_DEV=1 for vp dev)
npm run audit         # shipping deps only; the transitive pins are ADR-0016
npm run budget        # the §2 gate: run→layer, split into network vs the page's own work
```

`package.json` carries `overrides` for `vite` (the vite-plus toolchain) and for three
transitive security fixes Dependabot could not PR — `dompurify`, `fflate`, `image-size`.
[ADR-0016](docs/adr/0016-transitive-security-fixes-are-pinned-with-overrides.md) says
why, and which one breaks an unused Node CLI.

The site is served from `https://gis.zhu12345.us.ci/`, at the domain root, so Vite's `base` is `/`
and the dev server, preview server and deployed site agree. Markdown is exempt from the formatter
(`.prettierignore`) — prose is hand-wrapped and oxfmt would reflow tables.

## Deploy

`.github/workflows/deploy.yml` runs `vp check` → `vp test` → `vp build` → Playwright against the
built site, writes `dist/config.json` as `{"backendUrl":""}`, then deploys the static Worker
`cloud-wasm-gis` from `wrangler.assets.toml` and smokes `https://gis.zhu12345.us.ci/api/health` and
`/`. It needs `CLOUDFLARE_API_TOKEN` (Workers Scripts:Edit, Workers Routes:Edit, and DNS:Edit on the
zone) and `CLOUDFLARE_ACCOUNT_ID`; a missing token fails the job instead of skipping the deploy.
`npm run site:dry-run` and `npm run site:deploy` do the same locally.

The optional backend has no public hostname: `wrangler.toml` sets `workers_dev = false` and the site
Worker reaches it through the `BACKEND` service binding. Workers Builds still deploys it from this
repo on changes under `server/**`, `wrangler.toml` or the lockfiles (`npm ci` → `npx wrangler deploy`),
so the public origin stays the single entry point. `.github/workflows/backend.yml` bundles the Worker
on every `server/**` change so a broken import fails without an account; its deploy step stays behind
the repository variable `DEPLOY_BACKEND_VIA_ACTIONS` so the two deployers cannot race — leave it unset.

GitHub Pages is retired: `.github/workflows/pages.yml` was deleted, Pages was disabled, and
`https://zhu181.github.io/cloud-wasm-gis/` is no longer a deployment target. Roll back by re-enabling
Pages and restoring a `/cloud-wasm-gis/`-based build, or by re-attaching a Worker route, not by
reintroducing a second production path.

## Licence

MIT — see [`LICENCE`](LICENCE).
