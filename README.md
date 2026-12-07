# cloud-wasm-gis

A single browser page that turns a bbox into a Sentinel-2 scene, runs geospatial work in
WebAssembly, and renders the result on the GPU — no backend, no API key. Planning lives in
[`docs/design/frontend-gis-prototype.md`](docs/design/frontend-gis-prototype.md); decisions live in
[`docs/adr/`](docs/adr/); the prototype's contract is [`docs/ctx-api.md`](docs/ctx-api.md).

Current state: **scaffold only** (M1 not started). The page renders a milestone list.

## Commands

Everything goes through Vite+ (`vp`), per [ADR-0008](docs/adr/0008-vite-plus-as-the-toolchain.md).
A direct `vite`, `vitest`, or `eslint` invocation is a defect.

```bash
vp install            # install deps (npm under the hood)
vp dev                # dev server at http://localhost:5173/cloud-wasm-gis/
vp build              # typecheck + production build into dist/
vp check              # format + lint + types — the single gate
vp check --fix        # same, writing fixes
vp test               # Vitest (no tests yet)
npm run test:e2e      # Playwright smoke test (starts vp dev itself)
```

The site is served from `https://zhu181.github.io/cloud-wasm-gis/`, so `base` is
`/cloud-wasm-gis/`. Markdown is exempt from the formatter (`.prettierignore`) — prose is
hand-wrapped and oxfmt would reflow tables.

## Deploy

`.github/workflows/pages.yml` runs `vp check` → `vp build` → Playwright against `vp preview`, then
deploys `dist/` to GitHub Pages on every push to `main`.
