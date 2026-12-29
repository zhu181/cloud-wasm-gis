# Acceptance: how the prototype is measured

Status: **spec, measured where it can be** (resolves #13). Single source for acceptance — the
design doc's appendix checklist points here. §1's automated gates are green in CI and logged in
§5; §4's gates have been run by a human and logged, and §2's single number is *deferred* by decision
(ADR-0012) with what it does measure recorded beside it. Constrained by ADR-0008 (`vp` only), ADR-0018
(one Cloudflare origin, no COOP/COEP yet), ADR-0010 (pasted device-flow token), ADR-0011 (optional
thin backend), ADR-0012 (the 2 s budget is measured, not gated), and the pinned contracts in `docs/ctx-api.md` and
`docs/worker-protocol.md`. Decisions quoted from closed issues #8, #10 and #11
where they bind.

Three instruments, one per question the prototype must answer:

1. **Playwright smoke** (automated) — the star chain works, on the real network. As of #71/#84
   every PR runs the whole gate (`.github/workflows/ci.yml`): `vp check` (format/lint/types), the
   dependency audit, the unit suite, the Playwright specs, and the §2 measurement with a 20 %
   regression bar — in that order, so a PR that fails the cheap jobs never spends a browser run.
2. **The 2-second budget** (manual, reference machine) — small data is fast.
3. **Manual checklists** — the plugin (M2) and openEO (M3) chains.

## 1. Automated: the Playwright smoke specs

The specs live in `tests/`, run by the existing `vp`-managed Playwright setup
(`npm run test:e2e`; config in `playwright.config.ts`, `vp preview` of the built
artifact by default — run `npm run build` first — and `PLAYWRIGHT_DEV=1` for
`vp dev` locally):

- `tests/smoke.spec.ts` (exists) — shell renders quietly; with no backend
  configured only the paste box is offered (ADR-0011's backend-absent path).
- `tests/header.spec.ts` (this issue) — the header's GitHub and API links
  carry their exact hrefs, the References popover is closed until clicked and
  then exposes the nine README links, and the header (popover open or closed)
  does not overflow at 375px. Its test ids are `header-links` and `references`.
- `tests/references.test.ts` (this issue) — the header's nine reference URLs
  and the README's `## References` list are the same nine, in the same order,
  read out of both files as text.
- `tests/star-chain.spec.ts` (this issue) — bbox → Sentinel-2 → COG → NDVI →
  layer present. It is skipped (`test.describe.skip`) until the M1 UI ships and
  activates with a one-word edit; its header comment IS the data-testid
  contract M1 must implement (`map`, `draw-bbox`, `stac-results`,
  `stac-result[data-item-id]`, `script-editor`, `run-button`, `run-error`,
  `layer-panel`, `layer-item[data-name][data-provenance]`).
- `tests/kernel.spec.ts` (M2 slice 1) — the shipping path for `ctx.run`: the
  worker fetches both geolibre-wasm binaries from
  `public/vendor/geolibre-wasm-<version>/`, instantiates them, lists the
  allowlist, and runs one guest tool (`raster_summary_stats`) over a 2x2 COG
  inlined as base64. It asserts the loader's own "analysis kernel ready" line,
  so a wasm that failed to instantiate fails the spec.
- `tests/plugin.spec.ts` (M2 slice 2) — a real wasm module dropped in, run
  against `/work`, its output file rendered.
- `tests/cog-layer.spec.ts` (M2 slice 3) — `ctx.raster.load` on a live SCL
  asset, then `ctx.map.addLayer` bytes: a deck.gl canvas appears and the layer
  registry row is `kind="cog"`.
- `tests/raster-plain-geotiff.test.ts` (M3 slice 2) — the whole-file path:
  a striped GeoTIFF (what `save_result("GTiff")` writes) is decoded through the
  geolibre fallback, a tiled non-COG still takes the COG reader, a WGS84 bbox
  windows it, and an image over the memory budget is refused. Fixtures are built
  in-repo (`tests/helpers/plain-geotiff.ts`), so this needs no token or credits.
- `tests/raster-asset-url.test.ts` (M3, thin backend) — which URL each asset read
  takes: CDSE's presigned hosts go through `/api/fetch` when a backend is
  configured, CORS-open hosts (the openEO API included) stay direct, and with
  no backend nothing is rewritten. `tests/raster-plain-geotiff.test.ts` covers
  the striped decode behind it.
- `tests/login.spec.ts` (M3 slice 1) — an expired pasted token is refused from
  its `exp` claim before any request, a live one is accepted with zero
  outbound fetches, and neither lands in `localStorage`/`sessionStorage`.

**No-flake waiting on real network fetches** (full rationale in the spec
header): every stage awaits an explicit observable — result rows, the layer
registry panel — with generous per-stage timeouts (search 60 s, run 240 s,
layer 30 s), never a fixed sleep. This is the pattern proven by
`spike/byte-to-layer/screenshot.mjs` (`domcontentloaded` + `waitForFunction`
on a readiness flag, console/pageerror capture, 120 s budget). Layer presence
is asserted on the main-thread layer registry (worker-protocol §3), never by
sampling map pixels. CI keeps `retries: 1` + `trace: on-first-retry`.

The star-chain spec is functional, not a stopwatch: it prints the measured
run→layer duration so a manual invocation yields budget evidence (§2) for free.

## 2. The 2-second budget

> Success criterion (design doc §3): "small data produces a result within 2
> seconds of pressing run".

**Measured window: from the click on Run (the main thread sends the `run`
message to the worker) to the moment the NDVI layer's first frame is visible —
operationally: the `layerAdded` ack has landed and the layer row has appeared
in the layer registry.** Everything inside one script run is included: signed
asset URL, COG window fetches (red + nir), band decode, NDVI computation,
result encode, worker→main transfer, layer registration, first paint.

**Excluded** (all one-time or human-paced, so they cannot be inside a
per-press budget):

- Page load and bundle download (spike: 0.72 MB gz) — once per session.
- Worker start and the ~6.5 MB wasm-bindgen kernel load — the budget only
  starts when the worker has reported `ready` (worker-protocol §2), which the
  page reaches before the first run. A cold first-run-after-load is measured
  and recorded as evidence but is not the gated number.
- Drawing the bbox and picking the scene: human time on already-cached state.
  The budgeted chain assumes the STAC item is already selected when Run is
  pressed; the script then does the whole fetch→NDVI→layer leg.
- Basemap tile fetches.

**Reference machine** (the machine the 2 s gate is measured on): a current
developer desktop/laptop — 4+ cores, ≥ 16 GB RAM — running current stable
Chromium, on broadband of **≥ 50 Mbps down with RTT ≤ 50 ms** to
`e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com`.

**Status (2026-12-09): measured, not gated — see [ADR-0012](adr/0012-budget-is-measured-not-gated.md).**
The best egress available to this project is 2.77 Mbps (18× short of the precondition), so the
number cannot be produced here; what the evidence log records instead is the page's own share
(573–1380 ms) and the transfer time tagged with its route.

**CI measures it, but does not gate the 2 s number.** The spike proved why a
wall-clock assertion cannot live in CI: S3 COG fetches are TTFB-dominated and
vary from 5 s to 98 s depending on egress
(`research/cog-bytes-to-layer.md` cost table), and a GitHub `ubuntu-latest`
runner's egress is uncontrolled, so an assertion on the number would flake by
construction. The 2 s gate stays manual: measured on the reference machine (or
any machine, with its numbers recorded), appended to the evidence log (§5). CI
asserts the chain *works*; the reference machine asserts it is *fast*.

**How to measure it.** `node scripts/measure-budget.mjs` (against `vp preview` of a build, or
`APP_URL` pointing anywhere) runs the star chain like `tests/star-chain.spec.ts` and then splits the
click→first-frame interval in two: the wall clock of the S3 band range reads, and everything else
(decode, NDVI, worker→main transfer, paint). One number says pass/fail; the split says whose fault a
slow run is. The first measurement on the author's machine is in §5 — it is over budget, and the
split shows the page's own share is under a second while the network delivered 0.42 Mbps against
the 50 Mbps the gate assumes.

**What CI does with it (#70).** The `budget` job in `.github/workflows/ci.yml` runs the same script
on every PR with `--json` and uploads the measurement. It does **not** assert the 2 s number — the
runner's egress is not the reference machine's, and an assertion on it would flake by construction.
What it asserts is *no regression*: more than 20 % slower than the committed baseline
(`budget/baseline.json`, seeded from the first `main` run; `budget/README.md` has the rules) fails
the PR, and a runner that happens to be slow that day still passes if it is slow by less than that.
The reference machine keeps owning "is it fast"; CI owns "did it get worse".

**"Small data", numerically.** The spike pinned the size-independent fixed
costs: worker→main transfer ≈ 0.14 s, `COGSource.open` header decode ≈ 0.55 s
(`evidence/timings.json`: B01 2.15 MiB — `transferMs` 138.3, `openMs` 550),
and the all-JS bundle at 0.72 MB gz. That leaves ≈ 1.3 s of the 2 s budget for
the two band fetches plus compute. "Small data" is therefore defined as:

| cap | value | rationale |
|---|---|---|
| Asset bytes per band (post-`ctx.raster.window` range read) | **≤ 2 MiB** | ≈ 1.0 s per band pair at ≥ 50 Mbps with ≈ 0.3 s TTFB each; matches the spike's B01 (2.15 MiB) scale |
| Bands in flight | **2** (red + nir) | the star chain's NDVI needs exactly two |
| Window pixels per band | **longest edge ≤ 512 px** (≤ 0.26 Mpx) | `ctx.raster.window` picks the overview (`size: 512`); NDVI over a 512×512 grid is < 50 ms of JS |
| Result layer | single-band NDVI, ≤ 512 px longest edge | PNG → image source or COGLayer, per the #10 verdict |
| AOI bbox | ≈ ≤ 5 km edge at 10 m GSD | what yields a 512 px window from the 10 m overview |

With those caps the budget arithmetic on the reference machine is: two
fetches ≈ 1.0 s + decode/open ≈ 0.7 s + compute/encode < 0.1 s + transfer
0.14 s + first paint ≈ 0.2 s ≈ **2.0 s**. Any ingredient growing past its cap
(a bigger window, a third band, a multi-hundred-MB whole-file `load()`) takes
the chain out of the budget's scope — that is what openEO (M3) is for.

### 2b. The v1 commitments (#70)

Measured on a **mid-range 4-core laptop** (current stable Chromium, ≥ 16 GB), on two network profiles:
**broadband** (≥ 50 Mbps, RTT ≤ 50 ms to the S3 origin) and **throttled** (≈ 4 Mbps — a tethered phone or hotel
Wi-Fi). Every row names its instrument; a row is a *commitment* only where the instrument can be run by CI.

| # | budget | broadband | throttled | instrument | gated? |
|---|---|---|---|---|---|
| 1 | cold load → first usable editor | ≤ 2 s | ≤ 4 s | Playwright `load`→ready flag | manual (laptop/phone), CI records |
| 2 | Run → layer, page-owned share | ≤ 1.5 s | ≤ 1.5 s | `scripts/measure-budget.mjs` (total minus S3 fetch wall clock) | **CI: > 20 % regression fails** |
| 3 | worker cold start → `ready` | ≤ 1 s | ≤ 1 s | `worker-protocol` ready timestamp | manual, recorded |
| 4 | interaction frame | ≤ 100 ms with 8 × 512 px layers | same | Playwright trace / devtools FPS | manual, recorded |
| 5 | memory — soft line | warn at **1 GiB retained** | same | run ledger (#70), `memory` log line | CI (unit + smoke) |
| 6 | memory — hard line | refuse at **1.5 GiB**, tab alive | same | run ledger, `QUOTA` before allocating | CI (unit) |
| 7 | project quota | hard **200 MB** (`PROJECT_QUOTA_BYTES`); layer bytes cached only for derived/Artifact layers (#79) | same | `exportProject` / IndexedDB write size | CI (unit) |
| 8 | phone view | tracked, not gated | — | manual, iPhone-class | not gated in v1 |

Row 5/6 are enforced in the worker itself (docs/ctx-api.md §9): the ledger counts handles, COG bytes, tool output and
layer payloads **together**, because ten allocations that are each fine can still kill the tab. The soft crossing
warns once and names the five biggest holders (an evict-and-continue prompt); the hard crossing refuses before
allocating. A genuine heap death keeps #71's explicit message, `worker ran out of memory — history preserved`.

Row 2 is the only wall-clock number CI can own: the runner's egress is uncontrolled, so CI asserts *no regression*
against `budget/baseline.json` (> 20 % fails) and the reference machine keeps owning "is it fast" (ADR-0012).
The baseline must be seeded from a CI run — see `budget/README.md` for why a laptop's number is not comparable.

## 3. Manual checklist — plugin chain (M2)

Run on the reference machine, same S2 scene as the star chain. Record evidence
per §4. Grounded in the pinned plugin contract (`docs/ctx-api.md` §5; #5).

1. **Run.** Upload a custom `.wasm` (the WASI module built for the #5 spike)
   with the page's "Add .wasm" button, then invoke it from a script with
   `ctx.plugin.run("<file name>", { tool, args, input })`, mounting a band
   file as input (`ctx.plugin.list()` names what is loaded).
   *Expect:* it executes; produced files land in `result.files` and every file
   is exposed as assets on the returned ADR-0005 STAC Item
   (`processed_by: "plugin"`).
2. **Render.** `ctx.map.addLayer("out", result.files["out.tif"], { item: result.item })`
   on the same scene — the item in `opts` is what carries `processed_by: "plugin"`
   through to the layer panel; without it the layer is attributed `local`.
   *Expect:* layer appears in the registry with provenance `plugin`, drawn at
   correct georeferenced bounds (compare against the star chain's NDVI layer).
   A COG output renders on the GPU (`tests/cog-layer.spec.ts` covers that path
   with `ctx.raster.load` bytes instead of a plugin file).
3. **/work contract.** Script reads `stdout`, confirms inputs were mounted by
   filename and outputs harvested from `/work` (nested paths survive).
   *Expect:* matches the pinned contract: `fds[3]` = `/work`,
   `argv = ["plugin", tool, …]`, `{ debug: false }`.
4. **Failure paths.** Run (a) a module that traps (`unreachable`), (b) one
   that exits non-zero, (c) one that is not a wasm module at all.
   *Expect:* (a) resolves with `code: -1` and `trap` populated — a result, not
   a thrown error, and the worker is **not** replaced; (b) resolves with the
   exit code and `stdout` attached — never a silent success; (c) rejects with
   `PLUGIN_TRAP` ("could not be instantiated"), and the next run still works.
5. **Wall-clock budget.** Start a runaway plugin and wait past the 30 s
   budget (`PLUGIN_BUDGET_MS` in `src/worker/client.ts`). *Expect:* the run
   fails with `PLUGIN_TRAP` and the "worker was replaced" hint; the worker
   re-inits (~24 MB tools wasm reload); layers already acked stay on the map
   (worker-protocol §3); the next run works. Hitting Cancel inside a running
   `_start` takes the same path with `code: "CANCELED"`.

## 4. Manual checklist — openEO chain (M3)

Run on the reference machine. The login is the documented runbook
(`docs/openeo-device-login.md`) — the user does the terminal device grant and
pastes the token; **the `Authorization: oidc/…` wrapping (runbook §3b) is
backend behaviour owned by the worker's openEO client and is deliberately not
a user step**. ADR-0011's backend-absent path is an explicit item below.

1. **Token in.** Follow `docs/openeo-device-login.md` §1–3 in a terminal
   (device grant against the default public client), approve in the browser
   within the 10-minute window, paste the access token into the login panel.
   *Expect:* `ctx.openeo.connect` succeeds and shows user + backend.
2. **Expired-token guard.** Paste an already-expired token. *Expect:* refused
   up front from the JWT `exp` — no request is made.
3. **Batch job.** Run the editor's "openEO sample" script over the same scene
   (`load_collection` → ndvi → `save_result("GTiff")`), monitor via
   `JobHandle.status()`/`logs()`, then read the result — `job.result()` gives the
   STAC Item, `ctx.raster.load(result)` the bytes, `ctx.raster.window(bytes, …)`
   the window and `ctx.map.addLayer` the layer (docs/ctx-api.md §6b; the Range
   request is CORS-blocked, so the whole-file path is the supported one).
   *Expect:* the result arrives as a STAC Item (provenance `openeo`) and is
   rendered next to the local star-chain result, side by side.
4. **Token lifecycle.** Inspect DevTools (Application → Storage, and the URL).
   *Expect:* the token is nowhere in `localStorage`/`sessionStorage`/
   `IndexedDB`/the URL; reloading the page logs out. A token expiring mid-job
   surfaces as `OPONEO_AUTH`; the UI prompts for a fresh paste and never
   retries silently (that would spend the user's credits).
5. **Backend-absent path (ADR-0011, explicit).** With the default `dist/` (no
   `config.json` committed): the page offers only the paste box, `tests/
   smoke.spec.ts`'s "only the paste box is offered" test passes, discovery
   degrades with at most a console **warn** (an error fails the smoke test),
   and the full openEO chain above still completes via pasted token only.
   Then, with a backend configured: the "Log in with Copernicus" button
   appears **and the paste box is never hidden** — a broken backend must not
   remove the fallback.
6. **Byte proxy (local, no CDSE credits).** Drop an untracked
   `public/config.json` with `{"backendUrl": "http://localhost:5173"}`, run
   `vp dev` (with that file absent the dev server answers `404` for
   `config.json`, matching the deployed page), and curl
   `{backendUrl}/api/health` (expect `{"version":1}`) and
   `/api/fetch?url=<urlencoded CDSE asset>` (expect CDSE's own status relayed,
   `Access-Control-Expose-Headers` present, `Range` honoured with `206`).
   Reload the page: DevTools shows a `config.json` request followed by the
   health probe, no console warn, and the login panel keeps the paste box.
   *Expect:* a pasted-token run's result reads succeed with no CORS error; a
   non-CDS E host is still fetched directly (`tests/raster-asset-url.test.ts`
   pins the client rule).

One link of this chain is automated rather than manual: a job's id outlives the tab
([ADR-0015](adr/0015-job-ids-outlive-the-tab.md)). `tests/smoke.spec.ts` seeds the store, reloads, asserts the
Jobs panel shows the id and the age, and that **Load script** writes `ctx.openeo.job(…)` — with no
`ctx.openeo.submit` in it — into the editor; `tests/jobs.test.ts` pins the store's capping, dedupe and
silent-failure behaviour, and `tests/openeo.test.ts` pins that `job(id)` never posts to `/jobs`. What stays
manual is the part that needs a real token: a resume actually re-attaching to a live CDSE job (item 3, then
reload, then Load script → Run).

## 5. Evidence log

Each manual gate records: date, machine (CPU/RAM/network), browser version,
durations, and pointers to committed screenshots/console captures, in this
table. Automated gates point at the workflow run.

| date | gate | machine | result | evidence |
|---|---|---|---|---|
| 2026-12-07 | byte→layer spike (#10) | desktop, corporate network | SCL 144.9 KiB renders at correct bounds; cost table recorded | `spike/byte-to-layer/evidence/`, `research/cog-bytes-to-layer.md` |
| 2026-12-08 | **M1** star chain, automated (§1) | GitHub Actions `ubuntu-latest`, Playwright against `vp preview` of the built artifact | `bbox → Sentinel-2 → COG → NDVI → layer present` green in 3.7 s wall clock | run 48045045981 (`star-chain.spec.ts:56`); re-run on every push since |
| 2026-12-08 | M1 run→layer duration, CI datapoint | same runner (TFF-dominated egress, **not** the §2 reference machine) | `[star-chain] run → layer visible: 839 ms` | run 48080354316, "Smoke test the built site" step |
| 2026-12-08 | **M2** kernel tools, automated (§1) | same | boots in a worker, lists the allowlist, one guest tool answers on stdout — 3.2 s / 3.7 s | run 48050654021 (`kernel.spec.ts:37`, `:62`) |
| 2026-12-08 | M2 plugin, automated (§1) | same | a dropped `.wasm` runs; its trap comes back as `code: -1` with no run error — 1.6 s | run 48052991417 (`plugin.spec.ts:20`) |
| 2026-12-08 | M2 COG bytes → GPU, automated (§1) | same | `ctx.raster.load` on a live SCL asset → deck.gl layer row `data-kind="cog"` — 3.5 s | run 48064021835 (`cog-layer.spec.ts:20`); **one flake in eight runs** (first attempt timed out at 4 min, retry passed in 3.5 s) — run 48080354316 |
| 2026-12-08 | **M3** login guard, automated (§1) | same | expired token refused from `exp` with zero requests, live token accepted, nothing in storage — 1.4 s | run 48069067127 (`login.spec.ts:14`) |
| 2026-12-08 | M3 striped-GTiff read, automated | Node (Vitest), now gated in CI | striped fixture decodes via the geolibre fallback, tiled still takes the COG reader, bbox window correct, over-budget image refused | `tests/raster-plain-geotiff.test.ts`; 113 unit tests, `npm test` added to `pages.yml` this round |
| 2026-12-09 | **§4 item 6 and §5's deployed-Worker row — the thin backend, live** | Cloudflare Workers, `npx wrangler deploy` from this tree (version `89e798cc-7478-4da5-a011-79bd37864410`, 7.09 KiB / 2.33 KiB gzip) | `GET /api/health` → `200 {"version":1}`; preflight for `/api/fetch` from `Origin: https://zhu181.github.io` → `204` echoing exactly that origin, `Allow-Methods: GET, POST, OPTIONS`, `Allow-Headers: Content-Type, Range`; `/api/fetch?url=<CDSE collections>` → `200` with `Access-Control-Expose-Headers: content-range, content-length, accept-ranges, etag, last-modified`; a non-allowlisted host → `403 {"error":"host not allowlisted…"}` as designed | curl through a local egress proxy (workers.dev is unreachable directly from the author's network — a `502`/connect timeout, not a backend fault) |
| 2026-12-09 | **§4 item 5's configured-backend half, live** | same machine, Chromium, dev server, `public/config.json` point- ing at the deployed Worker | the page fetched `config.json`, probed `/api/health` (`200`) and rendered **both** the "Log in with Copernicus" button and the "Paste a token instead" box, with no console error — the first time a browser has seen a configured backend | `npx vp exec playwright test` on a scratch spec; the hermetic version is now `tests/smoke.spec.ts`'s "with a backend configured…" |
| 2026-12-09 | **Deploy on push (Workers Builds)** | Cloudflare Workers Builds, repo connected to `cloud-wasm-gis-backend` | commit `ca19f82` (a comment rewrap, `server/backend.ts`) produced versions `a5a15383…` then `18c4fbf2…` within ~60 s, both `version_upload` with the account owner as author — no `wrangler deploy` ran from any machine — and `/api/health` still answered `{"version":1}`. No API token exists in the repo | `npx wrangler versions list` / `deployments list`; health through an egress proxy |
| 2026-12-09 | **§3 item 4(c) — "not a wasm module at all"**, automated (§1) | GitHub Actions `ubuntu-latest`, Vitest (real host) + Playwright (built site) | a `<html>` page and a zip's magic bytes both reject at instantiation: the runner lets `WebAssembly.instantiate`'s `expected magic word` failure out, the API layer renames it `PLUGIN_TRAP` with the "wasm32-wasip1" hint, `pluginStarted` still precedes the throw, and the console stays empty — **0.01 s** | run 48333773231 (`tests/plugin.test.ts`, "refuses bytes that are not a wasm module", "names a file that is not a wasm module PLUGIN_TRAP") |
| 2026-12-09 | **§4's two-way rule, broken half**, automated (§1) | same, Playwright against `vp preview` of the built artifact | `config.json` → a backend whose `/api/health` answers 500: paste box visible, no broker button, **exactly one** `[thin-backend] … health probe returned 500` warn, no page-originated console error — **1.1 s** | run 48333773231 (`tests/smoke.spec.ts:57`); the browser's own "Failed to load resource: 500" lines are allowed for by name |
| 2026-12-09 | **The deployed pair, live** | `https://zhu181.github.io/cloud-wasm-gis/` (Pages build 48320509896) against the deployed Worker | the page fetched its own `config.json` (`{"backendUrl":"https://cloud-wasm-gis-backend.3092268416.workers.dev"}`, `200`), probed `/api/health` and rendered the broker button with the paste box intact — the shippable artifact, not a dev server | Playwright against the public URL through an egress proxy |
| 2026-12-09 | **§2 budget, via an egress proxy** | same machine, proxy on `127.0.0.1:40000` (direct S3 is throttled to 0.42 Mbps here) | run→layer **3925 / 3949 / 4426 / 4956 ms**; band reads 1.01 MiB from 3.0–3.8 s, **page's own share 573–1380 ms**; effective 2.25–2.77 Mbps. Better than direct (6001–20846 ms) but still far below the ≥ 50 Mbps the budget assumes, so **the gate stays open** and the page's share is what this run says it is | `HTTPS_PROXY=http://127.0.0.1:40000 npm run budget` (both the config and the script honour `HTTPS_PROXY`) |
| 2026-12-09 | **§4 items 1–3 — the openEO chain, live** | author's machine, Chromium, dev server, real device-flow token for account `f342eadd…`, 8 h lifetime | job **`j-26120913000344c4b100851d3d7c3e84`**: device grant approved in a browser → token pasted → `load_collection("SENTINEL2_L2A")` → `ndvi` → `save_result("GTiff")` submitted, polled through queue → finished in **164 s**, `job.result()` read the presigned asset whole, `ctx.raster.window` decoded the striped GTiff and `ctx.map.addLayer` painted it. No console errors, no run error | `OPENEO_ACCESS_TOKEN=… npx vp exec playwright test tests/openeo-chain.spec.ts` (new spec, skipped without a token) |
| 2026-12-09 | **§2 budget**, author's machine — *deferred, ADR-0012* | i7-7700 (4c/8t), 32 GB, Chrome stable, `vp preview` of `vp build`; egress to `us-west-2` measured at 0.42–1.2 Mbps with 0.7–0.9 s TTFB (the gate assumes ≥ 50 Mbps, RTT ≤ 50 ms) | run→layer **6001 / 13130 / 20846 ms** across three runs — over. The split: band range reads 5138–20131 ms, **everything the page owns 715–863 ms** | `scripts/measure-budget.mjs`; raw egress check with `curl -r 0-262143` |
| 2026-12-08 | M3 byte proxy, local | dev machine, `vp dev` | `/api/health` → `{"version":1}`; `/config.json` → 404 without the pointer and the pointer verbatim with it; `/api/fetch` relays CDSE's own 400 verbatim (real DNS + TLS, no credits); expose-headers present | §4 item 6, run by hand this round |
| 2026-12-08 | M3 backend bundling, automated | GitHub Actions | Worker bundles at 7.09 KiB / 2.33 KiB gz; deploy + health steps skip cleanly without credentials | run 48080354238 (`backend`) |
| 2026-12-10 | **collection browser, the live artifact** | author's machine, Chromium, Playwright against `https://zhu181.github.io/cloud-wasm-gis/` (Pages build of `186a20d`) | 9 STAC collections listed from the real Earth Search; the openEO tab lists 138 (filter `sentinel2` → `SENTINEL2_L1C`, `SENTINEL2_L2A`); a pick rewrote the `openEO job:` line; **zero console errors** — cross-origin reads from the *production* Pages origin, which is the specific claim in ADR-0014. The backend health probe timed out from this network (`*.workers.dev` is unreachable here — the documented network fact), so the broker button was absent and the page fell back to the paste box: ADR-0011's backend-absent path, observed rather than assumed | scratch Playwright spec against the public URL; the hermetic version is `tests/smoke.spec.ts`'s "the collection browser lists, filters, and a pick becomes the search" |
| 2026-12-12 | **backend custom domain, live** | `https://cloud-wasm-gis-backend.zhu12345.us.ci` | TLS 1.3 with Google Trust Services certificate (SANs apex, backend, `*.backend`; valid to 2027-02-10); `GET /api/health` → `200 {"version":1}`; preflight from `https://zhu181.github.io` → `204` with `Content-Type, Range` / `GET, POST, OPTIONS` / max-age 86400; CDSE catalogue fetch through `/api/fetch` returned product JSON; `/` and unknown API → 404 JSON. Hostname detached at cutover; see the next row | `cf` zone/cert inspection plus direct HTTPS probes from a network that can reach Cloudflare |
| 2026-12-12 | **one-origin migration, live cutover** | GitHub Actions deploy run `48983060493` on `main` (`94fc2fb`) to `https://gis.zhu12345.us.ci/`, then direct browser-UA probes and a Chromium load | build/unit/Playwright/Wrangler steps green; post-deploy smoke passed; root `200` title `Cloud WASM GIS`; `/config.json` `200 {"backendUrl":""}`; `/api/health` `200 {"version":1}`; SPA fallback `200`; unknown `/api/nope` `404` JSON; `/api/fetch` against the CDSE catalogue returned real product JSON; CORS echoed only `https://gis.zhu12345.us.ci` after `PAGES_ORIGIN` was removed (`https://zhu181.github.io` got no CORS header); preflight `204`; browser load had 4 canvases, no same-origin failures, no console/page errors. Backend custom domain detached (old host `NXDOMAIN`), both Workers `workers_dev = false`, Pages workflow deleted and Pages disabled. Rate-limit binding reports `600 requests/60s`; a live burst probe was inconclusive and is deliberately **not** an acceptance gate because Cloudflare WAF/protection can answer before the limiter (per-location/approximate counts are documented in ADR-0018) | `gh run view 48983060493`; `python .scratch/verify-site.py` (browser UA); `node .scratch/live-check.mjs`; Cloudflare API domain/subdomain checks; `gh api -X DELETE repos/zhu181/cloud-wasm-gis/pages` |
| 2026-12-12 | **one-origin site Worker, pre-deploy gate** | local Windows, Node 24, `vp check` + `vp test` + `vp build` + Playwright against `vp preview` + `wrangler deploy --dry-run` | format/lint/types green (18 pre-existing warnings, 0 errors); 208 unit tests pass (1 skipped); 32 Playwright tests pass against the built artifact (1 skipped: the CDSE-token chain); `dist/` builds with `base: "/"`; Wrangler reads 141 assets, bundles `server/static.ts` at 1.76 KiB / 0.81 KiB gzip and reports `BACKEND`, `ASSETS`, `API_RATE_LIMITER` (600/60s) bindings | `npm run check`, `npm test`, `npm run build`, `CI=1 npm run test:e2e` (32 passed / 1 skipped / 0 failed), `npm run site:dry-run`; this gate preceded the live cutover row above |

### Defects the live run found

The chain had never been run against CDSE, and three client-side defects proved it — each invisible
to the unit suite, which stubs `fetch`:

1. **Wrong base path.** The client called `https://openeo.dataspace.copernicus.eu`, but the API is
   served under `/openeo/1.2`. The bare host answers `404` for `/collections`, and that 404 carries
   no CORS header, so the browser reported it as `Failed to fetch` — a network error, not a 404.
2. **Wrong `Authorization` header.** A bare `Bearer <token>` is `403` on `/me`; CDSE wants
   `Bearer oidc/CDSE/<token>` (the runbook's own §3b). The code did not do what the runbook said.
3. **Wrong job body.** `POST /jobs` takes `{ title, process: { process_graph } }`; the client posted
   the graph flat and got `400 ProcessGraphMissing`.

All three are fixed and pinned by `tests/openeo.test.ts` (the base path and the scheme are asserted
as literals, so a future "tidy-up" cannot quietly reintroduce them), and `docs/ctx-api.md` §6 now
records the wire shapes. `tests/openeo-chain.spec.ts` is the regression test that runs when a token
is supplied.

### A test that was lying

`tests/smoke.spec.ts`'s "with no backend configured, only the paste box is offered" asserted the
broker button was absent *immediately* after load. With an untracked `public/config.json` present it
still passed — because discovery had not finished, not because there was no backend (the same page,
given 12 s, rendered the button). The 404 is now stubbed with `page.route`, so the test states its
own precondition instead of borrowing it from the filesystem, and the positive case is a second
test that stubs a backend and asserts both controls.

### Deferred, with decisions on the record

These are not "still unproven" — each has a written decision, and re-opening one is a deliberate act.

1. **§2, the 2 s budget number.** Measured five times on every route the maintainer's machine has
   (direct, egress proxies on `:40000` and `:7890`); the best is 3925 ms with a 1.01 MiB transfer at
   2.77 Mbps, against a gate that assumes ≥ 50 Mbps. No better route exists — the maintainer says so
   plainly, and the numbers agree (best route is 18× short). **ADR-0012** records the decision: the
   criterion stays, the gate is deferred indefinitely, and what is tracked instead is the **page's own
   share — 573–1380 ms across five runs**, which is inside the budget. The instrument is
   `node scripts/measure-budget.mjs`; the day a 50 Mbps path exists, one run settles it.
2. **The four Dependabot findings** (2 high, 2 moderate). Deferred by decision on 2026-12-09 in
   favour of closing the evidence log; nothing in the bundle is user-facing input, and the page has
   no auth surface of its own (the token lives in memory and is never persisted).

### Unproven — the honest list

One clause left in the whole checklist:

1. **§4 item 4's live half.** The token-storage half is asserted hermetically
   (`tests/login.spec.ts`), but a token *expiring mid-job* has never been seen live. The mechanism
   is that the broker task drops the token and the next `ctx.openeo` call throws `OPENEO_AUTH`; what
   an eight-hour wait would add is the same code path, observed late. Deliberately deferred: it costs
   one working session's wall clock and cannot be forced (the CDSE token lifetime is the server's).
