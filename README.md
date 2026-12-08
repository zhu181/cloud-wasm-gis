# cloud-wasm-gis

A single browser page that turns a bbox into a Sentinel-2 scene, runs geospatial work in
WebAssembly, and renders the result on the GPU — no backend, no API key. Planning lives in
[`docs/design/frontend-gis-prototype.md`](docs/design/frontend-gis-prototype.md); decisions live in
[`docs/adr/`](docs/adr/); the prototype's contract is [`docs/ctx-api.md`](docs/ctx-api.md).

Current state: **M1 shipped, M2 in progress.** Draw a box → Sentinel-2 scenes → COG windows →
NDVI layer in the browser, plus two local wasm surfaces under the script's `ctx`:

- `ctx.run` — the five curated geolibre-wasm tools (`listTools`, `tool`, `rasterCalculator`), loaded
  lazily so the first page view pays nothing.
- `ctx.plugin` — drop your own wasm32-wasip1 module with "Add .wasm" and run it against `/work`;
  a hung plugin is killed by replacing the worker (30 s budget).

Layers come in two shapes: an image becomes a PNG painted as a MapLibre image source, and COG bytes
(`ctx.raster.load(...).data` or a plugin output file) go straight to deck.gl's `COGLayer`, which
tiles them from the file's own georeferencing — deck.gl is loaded lazily, on the first COG layer.

M3 is in progress: `ctx.openeo` connects with a pasted token (ADR-0010), lists
collections, and runs an openEO batch job on CDSE — `submit`, then `status`/`logs`/`result`/`cancel` on the
handle. Result rasters are not fetched yet.

## Commands

Everything goes through Vite+ (`vp`), per [ADR-0008](docs/adr/0008-vite-plus-as-the-toolchain.md).
A direct `vite`, `vitest`, or `eslint` invocation is a defect.

```bash
vp install            # install deps (npm under the hood)
vp dev                # dev server at http://localhost:5173/cloud-wasm-gis/
vp build              # typecheck + production build into dist/
vp check              # format + lint + types — the single gate
vp check --fix        # same, writing fixes
vp test               # Vitest (unit: worker runner, protocol, client)
npm run test:e2e      # Playwright (smoke, star chain, kernel, plugin; starts vp dev itself)
```

The site is served from `https://zhu181.github.io/cloud-wasm-gis/`, so `base` is
`/cloud-wasm-gis/`. Markdown is exempt from the formatter (`.prettierignore`) — prose is
hand-wrapped and oxfmt would reflow tables.

## Deploy

`.github/workflows/pages.yml` runs `vp check` → `vp build` → Playwright against `vp preview`, then
deploys `dist/` to GitHub Pages on every push to `main`.
