# Performance and memory baseline — measured costs and limits for v1 budgets (ticket #62)

Baseline compiled **2026-12-25** at `f0861fd` (working branch `research/performance-memory-baseline`).
No budget is set here — this is the evidence the grilling ticket (#70) sets budgets against.
Unexecuted or unreachable items are called out as gaps rather than filled in.

## Bottom line

- Own page assets measured today total **1.44 MiB gzip** (1,506,281 B) plus codicon font 154.5 KB, before
  worker scripts. Playwright observed the four worker scripts answering 200 on cold load; their dist
  gzip sizes add **1.87 MB** (`script-worker` 125.5 KB + `maplibre-gl-worker` 150.5 KB + `ts.worker`
  1,490.2 KB + `editor.worker` 99.2 KB), and the basemap tiles cost another **0.48 MiB**.
- The 2 s budget is **measured, not gated** (`docs/acceptance.md:106`, ADR-0012). On the author's
  i7-7700/32 GB machine today (2026-12-24/25, direct, headless Chromium, local preview) click→layer is
  **3.94–4.46 s**: network fetch 2.64–3.16 s, page-owned share **1.24–1.31 s**, effective
  **4.0–4.8 Mbps** against the 50 Mbps precondition. This is consistent with the recorded 2026-12-09
  result (page share 573–1380 ms, 2.25–2.77 Mbps through the proxy) and confirms the budget is
  network-bound here, not compute-bound.
- Worker/WASM memory has a **512 MiB per-run `memoryBudget`** that counts only `RasterHandle`s and
  `CogBytes` (`src/worker/runner/ctx.ts:18`, `docs/ctx-api.md:514-518`). Tool/plugin wasm linear
  memory, script JS heap, PNG-encode buffers and main-thread retained layers are outside it; wasm32's
  ceiling is 4 GiB with no package-declared maximum.
- First `ctx.run` lazily pulls the kernel: lib wasm **6,816,770 B** (2,089,387 gz) + CLI wasm
  **23,897,618 B** (7,910,601 gz) ≈ **30.7 MB raw / 10.0 MB gz**. `dist/` currently holds both twice
  (assets + `vendor/`), 61.5 MB of wasm; the largest single file (23,897,618 B) is **2.21 MiB below
  Cloudflare's 25 MiB per-static-asset limit**.
- Artifacts are retained **per layer while it is on the map** (PNG `ArrayBuffer`, COG bytes, provenance
  item) with no aggregate cap; the 512 MiB check is per payload, not a running total
  (`docs/adr/0019-artifacts-are-the-layers-own-bytes.md:19-21,47-48`).

## 1. Initial page weight — today and plausible v1

### 1.1 Build output (fresh, 2026-12-24 23:56 local)

`npm run build` (`tsc -b && vp build`, Node v26.15.1, Vite+ 8.4/rolldown, Windows, 8 logical CPUs):
success. `dist/` = **140 files, 77 MiB on disk**; gzip here is `gzip -9` on each dist file.

| file | raw bytes | gzip bytes | when fetched |
|---|---:|---:|---|
| `index-*.js` | 1,516,468 | 424,561 | initial (preloaded) |
| `editor.api-*.js` | 2,823,192 | 717,627 | initial (preloaded) |
| `toggleHighContrast-*.js` | 1,212,812 | 301,734 | initial (preloaded) |
| 3 CSS files (`index`, `editor`, `toggleHighContrast`) | 80,753 + 92,969 + 86,811 | 12,466 + 14,375 + 14,001 | initial |
| small helpers (preload/runtime/register/…) + `index.html` | ~9 KB | ~4.1 KB | initial |
| `codicon-*.ttf` | 154,520 | — | initial (font) |
| `script-worker-*.js` | 413,112 | 125,499 | worker spawn on app mount (`src/worker/client.ts:91`) |
| `maplibre-gl-worker-*.js` | 524,240 | 150,463 | MapLibre map init |
| `ts.worker-*.js` | 6,963,190 | 1,490,218 | Monaco TS service |
| `editor.worker-*.js` | 341,381 | 99,203 | Monaco |
| `lerc-wasm` chunk | 118,069 | 32,189 | only COG layer path (not initial) |
| `geolibre_wasm_bg-*.wasm` | 6,816,770 | 2,089,387 | first kernel load (`ctx.run`/`window`) |
| `geolibre-cli-*.wasm` | 23,897,618 | 7,910,601 | first kernel load (`ctx.run`) |
| `vendor/geolibre-wasm-1.9.0/{geolibre-cli,geolibre_wasm_bg}.wasm` | 23,897,618 + 6,816,770 | 7,910,592 + 2,089,378 | duplicate copies in `dist/` (see §5) |

Wasm is lazy: `src/worker/runner/kernel.ts:108-115` loads the kernel only on first `ctx.run`, and
`ensureLib` (`kernel.ts:86-88`) loads only the 6.8 MB lib for georeferencing/`window` paths;
`docs/ctx-api.md` amendments likewise state `geolibre-wasm 1.9.0 lazily on the first ctx.run call` and
`neither wasm is fetched before that, so the M1 page weight and the 2 s budget are unchanged`.

### 1.2 Measured cold load (local `vp preview`, 2026-12-24 23:58)

Headless Chromium (Playwright bundled), i7-7700, local preview, no throttling: 38 responses finished.
Own (`localhost`) response bodies summed to **1,669,430 B**:

| bucket | bytes | notes |
|---|---:|---|
| own page assets | 1,506,281 | ≈1.44 MiB; includes JS/CSS/font/register/etc. |
| inherited worker scripts | (1,865,383 gz from dist) | four workers observed HTTP 200; Playwright reported `responseBodySize: 0` for worker fetches, so sizes are from dist not wire capture |
| basemap tiles | 501,259 | 16 autonavi tiles, third-party |
| STAC collections JSON | 8,629 | `earth-search` `/v1/collections` |
| total observed own page payload | 1,669,430 | ≈1.59 MiB (before worker scripts) |

Caveats: preview is uncompressed? Vite preview serves gzip/brotli; these byte counts are what the
browser received. Worker-response bytes were **not** independently captured — worker HTTP 200 is
evidenced, sizing is from the dist table.

### 1.3 Plausible v1 page weight

| scenario | own transfer (gz) | basis |
|---|---:|---|
| current landing, page thread only | 1.59 MiB incl. font | measured above |
| current full cold load incl. worker scripts | ≈3.4–3.5 MiB | measured + dist gzip sizes for workers |
| + COG path (`lerc-wasm` + deck.gl render code already bundled) | +32 KB lerc wasm; deck.gl code is in `editor.api`/`index` today | `research/cog-bytes-to-layer.md` bundle table: all JS+CSS+lerc-wasm 2.60 MB raw / 0.72 MB gz for the spike's minimal import graph; current app's 3 main JS chunks alone are 1.44 MB gz (superset) |
| + first `ctx.run` kernel fetch | +10.0 MB gz (30.7 MB raw) once per worker lifetime | `kernel.ts` paths, dist sizes; after a plugin timeout/trap the worker is replaced and the kernel reloads next run (`src/worker/client.ts:16,120-128`) |

The 2 s budget's own fixed-cost baseline (`docs/acceptance.md:137-143`) used the spike's 0.72 MB gz
all-JS bundle — that is **stale for the current app**, whose main thread alone is already 1.44 MB gz.
This only matters if onboarding/worker-ready time is ever budgeted; §2 excludes page load.

## 2. The 2-second budget — status and measured splits

### 2.1 Definition and status

- Window: click on Run (main sends `run`) → NDVI layer's first frame visible (`layerAdded` ack landed
  and layer row visible). Includes signed URL, COG window fetches (red + nir), decode, NDVI compute,
  result encode, worker→main transfer, layer registration, first paint (`docs/acceptance.md:80-87`).
- Excluded: page load/bundle, worker start + ~6.5 MB wasm-bindgen kernel load (budget starts once
  worker reported `ready`), bbox draw/scene pick, basemap tiles (`docs/acceptance.md:89-98`).
- Reference machine: current developer desktop/laptop, 4+ cores, ≥16 GB RAM, current stable Chromium,
  broadband **≥50 Mbps down and RTT ≤50 ms** to
  `e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com` (`docs/acceptance.md:100-104`).
- Status **2026-12-09: measured, not gated (ADR-0012)** (`docs/acceptance.md:106`); not in CI because
  S3 COG fetches are TTFB-dominated 5–98 s (`cog-bytes-to-layer.md` cost table); manual gate reopens
  when a ≥50 Mbps path exists (`ADR-0012`).
- "Small data" caps (`docs/acceptance.md:145-152`): ≤2 MiB asset bytes per band, 2 bands in flight,
  ≤512 px longest edge per window/result, AOI ≈≤5 km at 10 m GSD.

### 2.2 Recorded and fresh measurements

All rows: click→layer first frame, same script (`scripts/measure-budget.mjs`, budget 2000 ms).

| date (source) | machine / route | click→layer | band bytes, requests | fetch wall / TTFB | page-owned (“everything else”) | effective Mbps |
|---|---|---:|---|---:|---:|---:|
| 2026-12-09 (`acceptance.md` §5, ADR-0012) | author machine, egress proxy `127.0.0.1:40000` | 3925 / 3949 / 4426 / 4956 ms | 1.01 MiB | 3.0–3.8 s | 573–1380 ms | 2.25–2.77 |
| 2026-12-09 (`acceptance.md` §5, ADR-0012) | direct, raw curl | — | — | — | — | 83 KB/s (0.66 Mbps) |
| 2026-12-09 (`acceptance.md` §5, ADR-0012) | proxy `:7890` | 7500 ms | — | 6.4 s | 1068 ms | — |
| 2026-12-09 (`acceptance.md` §5) | author machine, i7-7700, 4c/8t, 32 GB, Chrome stable, `vp preview` | 6001 / 13130 / 20846 ms | — | 5.1–20.1 s band reads | 715–863 ms | 0.42–1.2 |
| 2026-12-24/25 (this ticket, fresh) | i7-7700, 31.9 GB, Windows, headless bundled Chromium, `vp preview`, direct | **3950 / 4460 / 3942 ms** | 1.50 MiB, 4 range requests | 2.64 / 3.16 / 2.71 s (TTFB 1143 / 1058 / 850 ms) | **1312 / 1298 / 1237 ms** | **4.77 / 3.98 / 4.65** |

The fresh runs were made with the script's own attribution logic
(`scripts/measure-budget.mjs:78-93`: total click→visible, fetch wall = first request start → last
finish, “everything else” = total − fetch wall) via a temporary harness against
`http://localhost:4173/`. Note the script's default `APP_URL` still points at
`http://localhost:4173/cloud-wasm-gis/`, which is stale since the root deployment changed in ADR-0018;
pass an explicit URL (or fix in the budget ticket).

CI evidence in `docs/acceptance.md` §5 (not budget measurements): star-chain run→layer 839 ms on
`ubuntu-latest` (TTFB/egress-dependent), star chain job green 3.7 s, kernel runs 3.2–3.7 s, plugin
1.6 s, COG bytes→GPU 3.5 s (one flake in 8), device-login 1.4 s. Treat these as functionality
evidence only, not reference numbers.

### 2.3 Run→layer cost split to set budgets against

| component | measured / assumed cost | source and status |
|---|---|---|
| worker→main transfer (COG `ArrayBuffer`, spike) | ≈0.14 s (138.3 ms for 2.15 MiB) | `spike/byte-to-layer/evidence/timings.json`, `cog-bytes-to-layer.md`; size-independent transcript, environment 2026-12-07 headless Chromium |
| `COGSource.open` header decode (spike) | ≈0.55 s (550 ms) | same; **not** the M1 PNG-window path — spike opened a COG for GPU rendering, M1 window/NDVI path decodes in worker |
| band fetch pair (2 × ≤2 MiB + TTFB) | budget ≈1.0 s at ≥50 Mbps; actual **2.6–3.2 s** here at 4–4.8 Mbps | `acceptance.md:154-155`; fresh measurement today |
| decode/open, NDVI compute, PNG encode | script put <0.1–0.3 s in the 2 s arithmetic (`compute/encode <0.1 s`, first paint ≈0.2 s); measured page-owned share 1.24–1.31 s includes decode + compute + encode + transfer + paint + ack | `acceptance.md:153-155`; fresh “everything else” |
| total page-owned (all non-network UI/work in window) | **573–1380 ms** historical; **1237–1312 ms** fresh | ADR-0012; fresh runs above |
| cold first run adds kernel load | not in window; ≈10 MB gz kernel on first `ctx.run` | `kernel.ts:108-115`; excluded by definition |

The `every non-network` share grew from 865–1068 ms (2026-12-09) to 1237–1312 ms (fresh headless
local preview), consistent with the app's added feature surface since the spike; both are well under
2 s. The budget's remaining headroom for network is 2.0 s − ~1.25 s ≈ 0.75 s on this hardware, which
two fetches at ≥50 Mbps + TTFB ≈ 0.3 s each still fit (~0.6 s), but at today's ~4.5 Mbps (1.5 MiB
takes ~2.7 s) they do not.

## 3. Worker / WASM memory limits and `memoryBudget` accounting

### 3.1 What `ctx.capabilities.memoryBudget` enforces

Default **512 MiB = 536,870,912 bytes** (`src/worker/runner/ctx.ts:18`; surfaced in
`ctx.capabilities` at `ctx.ts:183,192`; documented `docs/ctx-api.md:514-518`). Checked *before*
allocating and throws `CtxError("memory budget exceeded", { code: "QUOTA" })`. Enforcement points in
`src/worker/runner/raster.ts`:

| call | charged | check / line |
|---|---|---|
| `window` / plain TIFF decode | `width * height * 8` bytes (whole decoded band) | `raster.ts:208-210` and `331-334` |
| `readBand` / `stats` | `width * height * 8` (f64 per sample) | `raster.ts:465-470` |
| `open` handle | `width * height * bands * 8`; **cumulative live handles** `liveBytes + cost` | `raster.ts:582-606` |
| `load` | fetched asset `data.byteLength` | `raster.ts:515-519` |
| `writeCOG` | input `samples * 8` and output `encoded.byteLength` | `raster.ts:718-742` |

Handles are disposed at run end via `rt.onCleanup` (`raster.ts:418-435`), so the budget is **per run /
per payload**, not a running process cap. `liveBytes` counts only simultaneously open handles in one
run; it resets at run boundary. `docs/adr/0019:47-48` says this explicitly: “the 512 MiB check is per
payload, not a running total.”

### 3.2 Blind spots (not charged to `memoryBudget`)

- **Tool output inside the kernel:** “Tool output is not memory-budgeted. §9's memoryBudget counts
  RasterHandles and CogBytes; bytes handed to the kernel live in its own linear memory, which exposes
  no cap” (`docs/ctx-api.md:296-298`). Harvested `files` count only once back as ordinary
  `ArrayBuffer`s.
- **Plugin linear memory:** same wording (`docs/ctx-api.md:351-352`); a plugin can consume wasm
  memory up to 4 GiB before its 30 s wall-clock watchdog (`PLUGIN_BUDGET_MS = 30_000`,
  `src/worker/client.ts:16`) terminates the worker. No host-side memory cap exists; design amendment
  says “cap at link time with `--max-memory`” (`docs/design/frontend-gis-prototype.md` §9).
- **Script JS heap, PNG encode buffers, decoded renderer state on main thread:** not in `raster.ts`
  checks. The worker's color-map + PNG encoder (`src/worker/runner/map.ts`) allocates RGBA/PNG buffers
  not covered by the 512 MiB accounting.
- **Worker baseline:** two wasm binaries loaded in the worker (~30.7 MB raw) plus JS; compiled wasm
  code and linear-memory high-water persist across runs while the worker lives. Worker replacement
  resets it but the next run pays kernel reload again.
- **Transfer ownership:** buffers transferred worker→main (`postMessage` transfer) are detached in the
  worker; main thread keeps them as artifacts/layers. The budget cannot see main-thread heap at all.
- **wasm32 ceiling 4 GiB, no package max:** `docs/ctx-api.md:514-516` and prototype design §7/§9.
  Exceeding it fails in wasm allocation, not via a friendly `QUOTA`; worker is replaced after OOM
  (`ctx-api.md` §10 rule 6).

### 3.3 Retained layer / artifact bytes (main thread)

Per ADR-0019: main thread owns artifacts in a registry keyed by run/layer/current search
(`src/map/artifacts.ts`; `docs/adr/0019-artifacts-are-the-layers-own-bytes.md:15-21`). Bytes retained
while the layer is on the map:

| retained item | bytes | lifetime / cap |
|---|---|---|
| PNG layer bytes | encoded PNG `ArrayBuffer` (worker `OffscreenCanvas`/pure-JS PNG), e.g. ≤512×512 RGBA PNG; exact compressed size depends on palette, up to ~1 MB raw RGBA + PNG overhead | kept for download/export; layer drop releases (`src/map/layers.ts:36-45`, artifacts.ts:264) |
| COG layer bytes | whole COG `ArrayBuffer` handed to `COGLayer` (bounded only by source asset / 512 MiB `load` check) | kept while drawn; deck.gl needs same buffer across renders (`cog-bytes-to-layer.md`) |
| provenance `StacItem` | metadata JSON (small, but full STAC Item incl. assets) | kept with layer (`src/map/layers.ts:24-27`) and in search results state |
| all retained artifacts in a session | **no aggregate cap**; only per-payload 512 MiB and agent `get_artifact` 4 MiB base64 cap (`src/agent/tools.ts:50`; `docs/adr/0019:37-38`) | dropped layers and reload clear; never persisted |
| agent export descriptors | JSON `{name,kind,mime,bytes,layerId}` small | per run outcome |

ADR-0019 consequence notes memory “is bounded by what the page lets a script produce (the 512 MiB
per-payload budget), and a dropped layer returns it” — i.e. N simultaneous layers can each hold up to
the payload ceiling. Peak during transfer can include both worker copy/detached buffer and main-thread
copy; spike's `performance.memory` page heap stayed flat at 26 MB before/after for a 2.15 MiB COG
(`timings.json`), and full 10980² band memory remains unmeasured (`cog-bytes-to-layer.md` Unknown 5).

## 4. Realistic reference profile

For setting v1 budgets, the reference profile should pin all of:

- **Hardware:** current developer desktop/laptop, 4+ cores, ≥16 GB RAM
  (`docs/acceptance.md:100-102`). Concrete baseline measured here: Intel Core i7-7700 @ 3.60 GHz,
  4 cores / 8 logical processors, 31.9 GB RAM, Windows, headless Chromium bundled with the repo's
  Playwright (Node v26.15.1).
- **Browser:** current stable Chromium (the project's Playwright runs Chromium; Firefox/Safari
  behavior is untested, and `cog-bytes-to-layer.md` flags WebKit/Gecko blob-URL range parity unknown).
- **Network:** ≥50 Mbps down and RTT ≤50 ms to
  `e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com` (`docs/acceptance.md:103-104`).
  The author's real path measured 0.42–2.77 Mbps (2026-12-09) and 4.0–4.8 Mbps (2026-12-24/25):
  **no ≥50 Mbps reference path has been measured**, so the 2 s gate cannot be produced yet; ADR-0012
  says the budget is unverified until such a path exists.
- **Cold/warm state:** budget starts after worker `ready`; STAC item already selected; basemap tile
  fetches excluded; page load and first kernel load recorded separately (design/acceptance §2).
- **Measurement harness:** `node scripts/measure-budget.mjs` (or equivalent Playwright) must be run
  with `APP_URL` pointing at the deployed/preview root (`/` since ADR-0018), not the script's stale
  default `/cloud-wasm-gis/`; record date, machine, route, proxy, and all three splits (total, fetch
  wall/TTFB, everything else).

## 5. Cloudflare Workers / Static Assets limits relevant to this repo

Fetched 2026-12-24 from https://developers.cloudflare.com/workers/platform/limits/ (page last updated
2026-12-22). Applies to the site Worker (`cloud-wasm-gis`, `wrangler.assets.toml`) and backend Worker
(`cloud-wasm-gis-backend`, `wrangler.toml`), **not** to the browser-side WASM (browser memory is its
own process limit).

| limit | Workers Free | Workers Paid | repo relevance |
|---|---:|---:|---|
| Memory per isolate (JS heap + WebAssembly) | 128 MB | 128 MB | caps backend Worker buffers; proxy streams `upstream.body`, but `MAX_RESPONSE_BYTES = 1 GiB` (`server/backend.ts:39`) is a declarative size guard only, checks `Content-Length` when present and is not a memory bound; chunked/no-length responses bypass it and the isolate still dies at 128 MB |
| CPU time per HTTP request | 10 ms | 5 min (default 30 s) | site Worker only routes/rate-limits; backend proxy is I/O-bound, but device/token JSON work is small; free-plan 10 ms is the real risk if a backend route ever does crypto/large parse |
| Worker size | 64 MiB | 64 MiB | backend/site Worker scripts are tiny (`acceptance.md` §5: static Worker 1.76 KiB, backend 7.09 KiB) |
| Worker startup time | 1 second | 1 second | avoid top-level heavy work |
| Static Asset files per Worker version | 20,000 | 100,000 | current `dist/`: 140 files (both free and paid fit) |
| Individual Static Asset file size | 25 MiB | 25 MiB | largest file `geolibre-cli.wasm` = 23,897,618 B, 2.21 MiB below 25 MiB (26,214,400 B) |
| Requests/day | 100,000 | no limit | static asset/FETCH requests quota; rate limit binding is 600 req/60 s per IP (`wrangler.assets.toml:33-38`, ADR-0018) |
| Subrequests/request | 50 | 10,000 | proxy one fetch per `/api/fetch` |
| Simultaneous outgoing connections | 6 | 6 | not binding for one proxy fetch |
| Cache max object size | 512 MB | 512 MB | not currently used |
| Log size/request | 256 KB | 256 KB | not relevant |

Environment caveat: the repo does not record whether the deployment is on Cloudflare's Free or Paid
plan; CPU limits differ 30×. The 25 MiB per-asset limit is currently tight for `geolibre-cli.wasm`
(commit-pinned 1.9.0, 23.9 MB raw) — a future wasm bump could cross it; the build currently also
duplicates both wasm binaries (hashed `assets/` copies + `vendor/geolibre-wasm-1.9.0/` copies, 61.5
MB total) so any asset cap counts both copies (files 140 vs 20k is fine). `compatibility_date =
"2026-12-01"` in both wrangler configs.

## 6. Stale, environment-bound, and missing numbers — quick triage

| number | date / environment | status |
|---|---|---|
| 0.72 MB gz all-JS spike bundle; 2.60 MB raw | 2026-12-07 spike import graph | **stale for current app**; current main JS chunks alone 1.44 MB gz, page own response bodies 1.586 MB gz + font; spike remains valid only as the COG-path lower bound |
| COG fetch 10.1 s / 98.1 s, first render 12.9 / 100.4 s | 2026-12-07 Playwright headless Chromium, corporate network, TTFB-dominated S3 | **environment-bound**; use only for TTFB/size-independence lesson, not v1 target |
| transfer 0.14 s, `COGSource.open` 0.55 s | 2026-12-07 headless Chromium | fixed-cost estimate for COG layer path, not M1 PNG/window path; still the basis of `acceptance.md` §2 arithmetic |
| 2 s budget / 50 Mbps reference | definition 2026-12-09, not yet measured at ≥50 Mbps | **unverified**; measured-not-gated (ADR-0012) |
| 3925–4956 ms / 573–1380 ms / 2.25–2.77 Mbps | 2026-12-09 author machine + proxy `127.0.0.1:40000` | environment-bound; record route |
| 6001–20846 ms / 0.42–1.2 Mbps | 2026-12-09 author machine i7-7700, direct | environment-bound |
| 3.94–4.46 s / 1.24–1.31 s / 4.0–4.8 Mbps | 2026-12-24/25 i7-7700, 31.9 GB, Windows, headless Chromium, local preview, direct | **fresh today**, current build; still environment-bound network |
| CI run→layer 839 ms; chain 3.7 s | GitHub `ubuntu-latest`, 2026-12-08 | **not a budget number**; uncontrolled egress |
| dist 140 files / 77 MiB / wasm 61.5 MB duplicated | 2026-12-24 local build | fresh; inspect deploy workflow for generated `dist/config.json` |
| Cloudflare limits | fetched 2026-12-24, docs updated 2026-12-22 | authoritative docs; plan tier for this account not recorded |
| full-band 10980² memory; peak browser RSS during transfer; main-thread retained bytes; plugin/tool internal wasm memory | never measured | **gaps** |

## 7. Open questions the grilling ticket (#70) must decide

1. **Memory ceiling in practice:** what aggregate cap should the page/worker assume when
   `memoryBudget` is only per-payload 512 MiB and excludes wasm linear memory, script heap, PNG encode
   buffers, and total retained artifacts? One 512 MiB COG layer + a 512 MiB PNG layer + another run's
   retained bytes are currently allowed by design.
2. **Tool/plugin memory caps:** no host-side cap exists; only `--max-memory` at link time and the 30 s
   plugin watchdog. Should v1 budgets rely on the watchdog (wall clock) rather than memory?
3. **Worker persistence vs memory high-water:** the long-lived worker amortizes the ~10 MB gz kernel
   load across runs, but wasm memory high-water from a large decode remains until replacement. Is the
   512 MiB budget meant to bound the worker or only a single allocation?
4. **Page-weight budget:** should it be measured on transferred gzip bytes (own assets only), including
   eager worker scripts (currently ~3.4 MiB gz), excluding lazy kernel/wasm, or bounding `dist/` disk
   (77 MiB, duplicated wasm)? Should the dedupe/embedding of wasm in `dist/` be fixed before a budget
   is written down?
5. **Reference profile:** is i7-7700/32 GB + ≥50 Mbps to S3 still the right reference, and how will a
   ≥50 Mbps path be produced/verified? Until then, the only honest budget is a split budget
   (page-owned ≤ X ms, network separately) rather than a single 2 s wall clock.
6. **PNG vs COG retention:** ADR-0019 retains PNG bytes per layer; `acceptance.md` §2 caps result at
   512 px but never states total retained bytes across N layers. Should v1 set an aggregate artifact
   budget or keep per-layer only?
7. **Hosting plan and 25 MiB asset cap:** confirm Cloudflare plan (Free 10 ms CPU vs Paid) and whether
   `geolibre-cli.wasm`'s 23.9 MB headroom (2.21 MiB below the 25 MiB static-asset limit) constrains
   kernel version bumps; also fix `measure-budget.mjs` default `APP_URL` (`/cloud-wasm-gis/` stale →
   `/`).
