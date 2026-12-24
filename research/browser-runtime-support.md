# Browser, device and runtime capability constraints (research ticket #61)

Scope: what the **current** stack in this tree (`f0861fd`) requires from a browser/runtime, which
constraints are hard versus feature-detectable, and what is unverified. This file does **not** set
the v1 support policy — that decision belongs to #69. All browser-version claims below are from
published compatibility data and vendor docs fetched on **2026-12-24**; none were measured on real
devices except where the repo's own evidence is cited.

## 1. Pinned stack and what it implies

Versions from `package.json` and `package-lock.json`:

| Component | Version | Browser-facing requirement |
| --- | --- | --- |
| `maplibre-gl` | 6.21.0 | WebGL2, module worker, ES2020-era JS |
| `@deck.gl/mapbox` | 9.4.2 | WebGL2; deck.gl v9 defaults to the WebGL adapter (WebGPU is not production-ready per deck.gl docs); `MapboxOverlay` draws into MapLibre's context (`src/map/render.ts:20-30`) |
| `@developmentseed/deck.gl-geotiff` / `deck.gl-raster` | 0.10.0 | WebGL2 `COGLayer` fed with raster bytes (`src/map/render.ts:20-37`) |
| `@bjorn3/browser_wasi_shim` | 0.4.2 | Plain WebAssembly + WASI preview1; synchronous, single-threaded, no shared memory (`src/worker/runner/plugin.ts:1-20,106-116`) |
| `geolibre-wasm` | 1.9.0 | WASM (6.5 MiB lib + 22.8 MiB WASI CLI, ~29.4 MiB raw / ~10 MiB gzip; `research/geolibre-wasm-api.md:15-19`) |
| `monaco-editor` / `@monaco-editor/react` | 0.58.0 / 4.7.0 | Bundled, desktop browsers officially; vendor says **not supported in mobile browsers** |
| `@w3c/webmcp-polyfill` / `webmcp-types` | 0.2.2 / 0.2.1 | `document.modelContext` behind secure context; polyfill only emulates the page API (`src/agent/register.ts:30-48`) |
| Vite (`vite-plus-core`) | 8.4.0 | `build.target: "esnext"` (top-level await), `worker.format: "es"` (`vite.config.ts:84-87,101-104`) |
| Playwright | 1.58.2 | **Only** `Desktop Chrome` configured; no WebKit/Firefox/mobile projects (`playwright.config.ts`) |

Repo-side architecture constraints that turn into browser constraints:

- `crossOriginIsolated` is **false by design** on static Workers Assets hosting (no COOP/COEP
  headers; `docs/adr/0003-wasi-plugins-via-browser-wasi-shim-not-extism.md:3,7`,
  `docs/adr/0009-github-pages-hosting.md:16,18`; `wrangler.assets.toml` has no headers block).
  No `SharedArrayBuffer`, no WebAssembly threads, no `Atomics`, no Extism/WAMR background threads.
- Single long-lived module worker runs all user scripts and plugins (`docs/adr/0004-single-long-lived-worker.md:3`,
  `src/worker/client.ts:91-93`). Plugins are one synchronous `_start` call
  (`src/worker/runner/plugin.ts:1-20,106-116`); the only cancellation is main-thread
  `worker.terminate()` + respawn, with a 30 s `PLUGIN_BUDGET_MS` (`src/worker/client.ts:81`).
- All posting uses structured clone with transferable `ArrayBuffer`s; views at the boundary throw
  (`src/worker/protocol.ts:1-10,145,156`).

## 2. Hard version floors in the current code

Browser versions from MDN browser-compat-data (`@mdn/browser-compat-data@8.1.14`) and vendor docs,
fetched 2026-12-24. "Floor" = lowest version where **all** of the listed APIs exist; it is a
documentation floor, not a tested matrix.

| Requirement | Repo evidence | Chrome/Edge | Firefox | Safari / iOS Safari |
| --- | --- | --- | --- | --- |
| WebGL2 context | MapLibre 6.21, deck.gl 9.4.2 | Chrome 56 / Edge 79 | 51 | 15 (desktop and iOS) |
| ES module Worker (`{type:"module"}`) | `src/worker/client.ts:91-93`, MapLibre worker URL, Monaco workers `src/editor/monaco.ts:12-22` | 80 | **114** | 15 |
| ESM + top-level await build (`esnext`) | `vite.config.ts:101-104` | 89 | 89 | 15 |
| `File.arrayBuffer()` (plugin upload) | plugin picker path (`src/editor/PluginPanel.tsx:17`) | 76 | 69 | 14.5 |
| `PointerEvent` / `ResizeObserver` | `Splitter.tsx`, layout | 55/64 | 59/69 | 13/13.4 |
| `structuredClone` (log payload validation) | `src/worker/runner/log.ts:58` | 98 | 94 | **15.4** |
| `AbortController` | cancel paths | 66 | 57 | 12.1 |
| `AbortSignal.timeout()` | `src/backend-config.ts:48` | 103 (partial) / 124 (reason is `TimeoutError`) | 100 | **16** |
| `navigator.clipboard.writeText` (secure + permission) | `src/App.tsx:743` | 66 | 63 | 13.1 |
| `URL.createObjectURL(Blob)` | downloads / PNG | 19 | 19 | 6 |
| `localStorage` (prefs, job list) | `src/App.tsx:46,51,862`, `src/jobs.ts:26,51` | all modern | all modern | all modern (subject to ITP/private mode) |

Notes on the floors:

- **Module workers are the highest universal JS floor: Firefox 114** (2023-06-06); Chrome 80
  (2020-02-04); Safari 15 (2021-09-20). WebGL2 itself is older and now Baseline Widely Available
  (caniuse.com/webgl2, 97%+), but MapLibre **removed WebGL1 in v6** (MapLibre v6.0.0-2 release notes,
  2026-04-28, PR #7453), so a WebGL1-only browser is simply unsupported — there is no fallback path
  in the app and no `supported()` preflight in `src/`.
- Safari < 15.4 has no global `structuredClone`. The one call site is inside `try { structuredClone(...) }
  catch { JSON.stringify(...) }` (`src/worker/runner/log.ts:57-64`); on those versions the ReferenceError
  lands in the fallback, so log payloads degrade to strings rather than failing the run. Everything
  else on Safari 15.0–15.3 still depends on MapLibre/Deck rendering, which was not tested.
- `AbortSignal.timeout()` is unguarded in `src/backend-config.ts:48`; on Safari < 16 (or Firefox < 100)
  backend health checks would throw before fetching. This needs feature detection or a floor above Safari 15.
- WebAssembly itself is baseline in all evergreen browsers. The repo uses **no** shared memory,
  threads, SIMD or exception-handling assumptions in its own code. `browser_wasi_shim` runs pure JS;
  it does not need `crossOriginIsolated`. Any future plugin compiled with WASI threads would fail
  to instantiate here because `SharedArrayBuffer` is unavailable without COOP/COEP.

## 3. Browser-family support matrix (documentation-derived, 2026-12-24)

Legend: ✅ available in current releases; ⚠️ available but with a repo-side caveat; ❌ blocked by a
hard requirement or vendor statement. "Current" means latest stable at fetch date where checked;
exact numeric floors are in §2 — this matrix does **not** choose a minimum-version policy.

| Family / form factor | MapLibre WebGL2 + deck | Module workers + WASI plugins | Monaco editor | WebMCP page tools | Storage / secure context | Touch layout & AOI drawing |
| --- | --- | --- | --- | --- | --- | --- |
| Chrome / Chromium desktop (incl. Edge, Opera, Brave) | ✅ WebGL2 since 56; WebGPU path not used | ✅ floor 80; no threads needed | ✅ vendor-supported | ⚠️ native only in Chrome/Edge **Origin Trial** (149/150), Opera AI, Brave 1.102.2 expected 2027-01-05; polyfill otherwise | ✅ HTTPS/localhost secure; localStorage persists normally; quota throws on full disk | ✅ mouse AOI |
| Firefox desktop | ✅ WebGL2 since 51 | ✅ floor **114** | ✅ vendor-supported | ❌ nothing shipped; Mozilla standards position #1412 / Bugzilla 2018306; polyfill loads | ✅ secure on HTTPS/localhost | ✅ mouse AOI |
| Safari macOS | ✅ WebGL2 since 15 | ✅ module workers 15; floor 15.4 (log), 16 for `AbortSignal.timeout` | ✅ vendor-supported | ❌ nothing shipped; WebKit standards position #670; polyfill loads | ⚠️ ITP 7-day script-writable storage eviction after no interaction; storage quota policy Safari 17+ | ✅ mouse AOI |
| Chrome on Android | ✅ WebGL2 (caniuse 97%+ mobile) | ✅ floor 80/98; 103–123 partial timeout reason | ❌ vendor says Monaco unsupported on mobile | ⚠️ same Chrome OT story, not stable | ⚠️ private mode/quota; touch keyboard, viewport chrome | ⚠️ MapLibre pan/zoom touch works; **AOI drawing is mouse-only** (`src/map/MapView.tsx:194-218`, no `pointerdown`/touch handlers); CSS mobile layout at ≤900 px (`src/index.css:729-810`) |
| Firefox on Android | ✅ WebGL2 | ✅ floor **114** | ❌ mobile unsupported per vendor | ❌ none natively; polyfill loads | ⚠️ storage eviction/private | ⚠️ same mouse-only AOI |
| Safari on iOS (all iOS browsers use WebKit except EU alt engines iOS 17.4+/iPadOS 18+) | ✅ WebGL2 since iOS 15; Khronos wiki: all iOS browsers share WebKit | ✅ module workers iOS 15; floor iOS 15.4/16; single-thread WASM only | ❌ mobile unsupported per vendor | ❌ nothing shipped; polyfill would load on secure context | ⚠️ ITP 7-day eviction; 60%/80% disk origin/overall caps Safari 17+; background tab eviction | ⚠️ touch map works, AOI draw impossible by mouse listeners; `100vh` (not `dvh`) at `src/index.css:44,732`; toolbar targets 44×44 at ≤900 px |
| Samsung Internet | ✅ WebGL2 since 7.0 | ✅ Chromium-based; conservative floor Samsung 27 (full `AbortSignal.timeout`); module workers ≥ 15 | ❌ mobile unsupported | ⚠️ Chromium base, no shipped native OT in Samsung | ⚠️ as Chromium mobile | ⚠️ as Chrome Android |
| Desktop webviews / Tauri / Electron | Not a current target (static web app only); any embedded WebView inherits engine + version floors above | — | — | — | — | — |

## 4. Platform traps and constraints (evidence)

### 4.1 WebGL2 and GPU capabilities

- MapLibre GL JS v6 requires WebGL2 (WebGL1 removed in v6.0.0-2, 2026-04-28); deck.gl 9 / luma.gl 9
  also require WebGL2, with WebGPU experimental and "not production ready" (deck.gl docs). There is
  no WebGL1 fallback in the app, and no capability screen before MapView mounts.
- MapLibre publishes no official browser-version support matrix; its FAQ recommends feature-detecting
  WebGL. The app currently does not call MapLibre's `supported()` check anywhere.
- Texture/canvas limits are device-specific: WebKit bug 145998 set iOS canvas to 4096×4096; bug 271002
  raised it to 8192×8192 (reported 2024-03-14, landed 2024-03-15), leaving older iOS on 4096. WebGL
  `MAX_TEXTURE_SIZE` on mobile GPUs is commonly 4096; Khronos WebGL issue 3700 (2024-10-29) advises
  querying `gl.getParameter(gl.MAX_TEXTURE_SIZE)` and handling low limits. Repo does not query it.
  Any large PNG export / raster layer should feature-detect limits rather than assume desktop sizes.
- Context loss (`webglcontextlost`) has no explicit recovery UI in `src/`; mobile backgrounding and
  GPU memory pressure can lose the context.

### 4.2 WebAssembly / geolibre kernels

- Total shipped WASM is ~29.4 MiB raw / ~10 MiB gzip for the 5 v1 tools (`src/worker/runner/kernel.ts:1-16`,
  `research/geolibre-wasm-api.md:15-19`), loaded lazily once per worker; a worker respawn re-sends
  plugin bytes (`src/worker/client.ts`).
- No published iOS WebAssembly memory cap, but field reports are severe: WebKit bug 269777
  (2024-02-20; duplicate of 269937) reports only ~300 MB reliably available to WASM pages on iPhone
  Xs/iOS 17 (500 MB–1 GB on first visit, 300–500 MB after reload); Emscripten issue 24078 (2025-04)
  reports default 2 GB `MAXIMUM_MEMORY` OOMs on iOS and ~600 MB ceilings. WebKit bug 299731
  (2025-09-29) reports WASM threads exceeding 1.4 GB on iPad; not applicable to this single-threaded
  build. WebKit bug 314551 (2026-05-11) reports large multi-worker WASM crashes on iOS, with a
  single-threaded ~84 MB module working — the repo's ~29 MiB total is smaller, but **no iOS device
  measurement exists in this repo** (`docs/adr/0012-budget-is-measured-not-gated.md:17-28` notes the
  only measured reference machine is desktop, and the 2 s budget is not gated).
- ADR-0002 accepts the ~4 GiB single-threaded WASM memory ceiling as a design limit; on mobile the
  effective ceiling is much lower and undocumented. Out-of-memory kills the worker (respawn) or the
  tab; the UI has no memory preflight.
- Plugins are trusted, synchronous preview1 modules (`docs/adr/0003...:3,7`); a plugin larger than
  memory or compiled for unsupported WASM features (threads, GC, component model) fails at
  `WebAssembly.instantiate` (`src/worker/runner/plugin.ts:106-116`) and blocks the worker until the
  30 s watchdog terminates it.

### 4.3 Storage, eviction and secure context

- Secure context is required for `navigator.clipboard`, `crypto.subtle`, and WebMCP
  (`isSecureContext` gate in `src/agent/register.ts:33-36`; W3C WebMCP IDL `[SecureContext]` on
  `Document.modelContext`, Draft CG Report 24 Dec 2026; polyfill README: "API only exists in secure
  contexts, so serve your page over HTTPS or from localhost"). Deployed origin is
  `https://gis.zhu12345.us.ci` (`wrangler.assets.toml:5,20`) and dev uses localhost, so both are
  secure; a plain-HTTP LAN origin would silently lose WebMCP and clipboard.
- Clipboard write is permission-gated and may reject; the app catches and ignores
  (`src/App.tsx:743`).
- `localStorage` usage is deliberately non-critical: basemap key and openEO job history (max 8,
  `src/jobs.ts:20-27`), with try/catch around access (`src/jobs.ts:51,62-88`) so private mode or
  quota errors do not break the app. WebKit ITP deletes all script-writable storage after 7 days
  without user interaction (WebKit tracking-prevention page, fetched 2026-12-24); Safari 17+ quota
  is up to 60% of disk per origin / 80% overall with `QuotaExceededError` (WebKit blog 14403,
  2023-08-10). Expect job history/prefs to vanish; nothing in the app stores artifacts there.
- No service worker, IndexedDB, OPFS, `showOpenFilePicker`, or wake-lock usage is present in `src/`.
  File System Access APIs (`showOpenFilePicker` etc.) are Chromium-only anyway (Chrome 86+, no
  Firefox/Safari), so if added later they need a `<input type=file>` fallback (currently used).

### 4.4 Monaco editor

- Monaco's official compatibility statement: "supports Edge, Chrome, Firefox, Safari and Opera.
  The Monaco editor is not supported in mobile browsers or mobile web frameworks."
  (`https://microsoft.github.io/monaco-editor/`). The app still renders it at ≤900 px (16 rem high,
  `src/index.css:729-810`) and loads three dedicated workers (`src/editor/monaco.ts:12-22`), adding
  memory and module-worker pressure on phones and iOS. On mobile, typing, selection handles, IME,
  and soft-keyboard resizing are untested and explicitly outside vendor support.
- Monaco 0.58.0 was published 2026-11-23; the bundle is local (no CDN) and the acceptance spec
  forbids console errors (`src/editor/monaco.ts:6-8`), so any worker-load failure on an untested
  browser would surface directly.

### 4.5 Touch and small-screen constraints

- The only custom drawing interaction registers `mousedown` on the map (`src/map/MapView.tsx:194`);
  `dragPan` is disabled in draw mode (`src/map/MapView.tsx:292-303`) and Escape cancels. There is no
  pointerdown/touch handler, so drawing an AOI is impossible on a touch-only device; MapLibre's own
  pan/zoom touches still work outside draw mode. Splitter drags use pointer capture + keyboard
  arrows (`src/editor/Splitter.tsx`).
- The responsive CSS has one breakpoint (`max-width: 900px`, `src/index.css:729-810`): stacked
  columns, map row 60vh, editor 16rem, splitters hidden, 44×44 px Run/Clear/Copy targets. The page
  uses `height: 100vh` (`src/index.css:44`) and `min-height: 100vh` in mobile (`:732`), not `dvh`,
  so mobile browser chrome can hide content behind the URL bar.
- Viewport meta is present (`index.html`), so pinch zoom is not disabled.

### 4.6 WebMCP / agent tools

Native implementation status (WebMCP `implementation-status.md`, github.com/webmachinelearning/webmcp,
fetched 2026-12-24):

- Chrome: Origin Trial in Chrome 149 (local dev flag `about:flags#enable-webmcp-testing`); not stable.
- Edge: Origin Trial in Edge 150.
- Brave: compatibility in Brave 1.102.2, expected 2027-01-05.
- Opera AI (Opera One/GX/Air), Neon Chat, ChatGPT Desktop: supported.
- Firefox: standards position #1412, Bugzilla 2018306; nothing shipped.
- Safari: WebKit standards position #670; nothing shipped.
- Status page notes Meta Ray-Ban Display listed as coming soon, off by default.
- Spec is a W3C Community Group Draft (24 Dec 2026), not a W3C Standard; `document.modelContext`
  is `[SecureContext]`; older `navigator.modelContext` spelling was removed in May 2026. BCD 8.1.14
  has **no entry** for `Document.modelContext` / `Navigator.modelContext`, so compatibility cannot
  be derived from BCD.
- The polyfill (`@w3c/webmcp-polyfill` 0.2.2) only exposes the page-side API: it does not provide an
  agent or make any browser/agent connect. Without a native host, the feature is inert beyond
  registration; `src/agent/register.ts:30-48` gates on `"modelContext" in document` or secure-context
  polyfill import and tolerates registration failures per tool.
- ADR-0017:88-92 states the same matrix and notes registration has no `unregisterTool` (AbortSignal
  only), and the fallback for unsupported browsers is the Explorer + copy-script workflow.

## 5. Anything requiring feature detection

Not policy — these are the checks the code currently lacks or performs only partially:

1. WebGL2 creation / MapLibre `supported()` (no preflight in `src/`; no context-loss recovery).
2. Module worker construction (`new Worker(..., {type:"module"})`) and worker load errors — a
   pre-15 Safari or Firefox < 114 throws at construction; current UI shows nothing explicit.
3. `AbortSignal.timeout` (`src/backend-config.ts:48`) — Safari < 16 / Firefox < 100; needs a guarded
   call or a higher floor.
4. `structuredClone` (`src/worker/runner/log.ts:58`) — already caught, logs fall back to JSON
   strings on Safari 15.0–15.3.
5. `isSecureContext` + `document.modelContext` (`src/agent/register.ts:33-36`) — already guarded;
   also `permissions-policy: tools` if embedded in iframes (WebMCP spec).
6. Clipboard write permission/secure context (`src/App.tsx:743`) — already caught.
7. `localStorage` availability/quota (`src/jobs.ts:62-88`) — already caught.
8. WebGL limits (`MAX_TEXTURE_SIZE`, canvas 4096/8192 cap, `webglcontextlost`) — not queried.
9. iOS memory pressure — cannot be reliably queried from the web platform; requires device testing
   and OOM fallback.
10. `DeviceMemory` is Chromium-only (and not in this repo); avoid using it as a gate.

## 6. Repo test coverage and unknowns

- Playwright is configured only for `Desktop Chrome` (`playwright.config.ts`); there is no WebKit,
  Firefox, Android, or iOS CI project. Every "works on Safari/Firefox/mobile" statement is therefore
  documentation-derived, not tested in this repo. `docs/acceptance.md` records a manual
  browser/version check gate; whatever version is recorded there is the only observed evidence.
- No device measurement exists for iOS memory with the geolibre kernels, or for large COG/deck.gl
  layers on mobile GPUs.
- The `100vh`/soft-keyboard/Monaco-on-mobile behavior is unmeasured; Monaco's own docs disclaim
  mobile support, and AOI drawing has no touch handlers at all.
- MapLibre v6's exact minimum browser list is not published (only WebGL2 requirement), so the
  module-worker and JS-feature floors in §2 are the concrete constraints.
- `crossOriginIsolated` is intentionally false; any future dependency requiring WASM threads or
  `SharedArrayBuffer` cannot work without changing hosting headers (current static assets config
  has none).
- WebMCP native availability is a moving Origin Trial; the polyfill covers only the page API, and
  no stable browser guarantees an agent host.

## 7. Open questions for the support-policy ticket (#69)

- Which baseline is v1: latest-two-versions evergreen on desktop only, or a documented minimum
  (e.g. Chrome/Edge ≥ 124, Firefox ≥ 114, Safari ≥ 16) — and is Safari 15.4/16 the cutoff given
  `AbortSignal.timeout`?
- Is mobile a supported form factor at all given Monaco's explicit "not supported in mobile
  browsers" statement, the mouse-only AOI drawing, and the unmeasured iOS WASM memory ceiling?
  If yes: is a touch drawing path and `dvh` layout required before claiming support?
- Is Firefox ≥ 114 acceptable as the module-worker floor, or must the build stop using
  `{type:"module"}` workers / top-level await (which would require a bundler/architecture change)?
- Should the app add WebGL2 + module-worker preflight/fallback UI instead of relying on a browser
  floor, and should it query `MAX_TEXTURE_SIZE` before large layers/exports?
- Should Playwright add WebKit/Firefox/mobile projects (or device-lab checks) so claims stop being
  documentation-only?
- How is iOS memory/OOM expected to be handled — route around via smaller tools/tiling (ADR-0002
  already says this for the 4 GiB ceiling), warn, or exclude iOS from support?
- Is storage persistence expected at all, given ITP's 7-day eviction and Safari 17+ quotas (today
  job history and basemap preference are best-effort only)?
- Should WebMCP be framed as progressive enhancement only (polyfill + relay) since no stable
  browser ships it, and should secure-context requirements be documented for self-hosted HTTP
  deployments?

## Sources

- Repo at `f0861fd`: `package.json`, `package-lock.json`, `vite.config.ts`, `playwright.config.ts`,
  `index.html`, `wrangler.assets.toml`, `src/worker/client.ts`, `src/worker/protocol.ts`,
  `src/worker/runner/{plugin.ts,kernel.ts,log.ts,sandbox.ts,map.ts}`, `src/agent/register.ts`,
  `src/editor/monaco.ts`, `src/editor/Splitter.tsx`, `src/editor/PluginPanel.tsx`, `src/map/MapView.tsx`,
  `src/map/render.ts`, `src/App.tsx`, `src/jobs.ts`, `src/backend-config.ts`, `src/index.css`,
  `docs/adr/0002*`, `0003*`, `0004*`, `0009*`, `0012*`, `0017*`, `0018*`, `research/geolibre-wasm-api.md`.
- MDN browser-compat-data `@mdn/browser-compat-data@8.1.14` (`https://cdn.jsdelivr.net/npm/@mdn/browser-compat-data@8.1.14/data.json`),
  fetched 2026-12-24: WebGL2, Worker module type, structuredClone, AbortSignal.timeout, File.arrayBuffer,
  ResizeObserver, PointerEvent, WebAssembly, StorageManager, Clipboard, URL.createObjectURL,
  File System Access, wakeLock, deviceMemory.
- caniuse.com/webgl2 (Baseline Widely Available, 97%+), fetched 2026-12-24.
- Khronos WebGL blog "WebGL 2.0 Achieves Pervasive Support from all Major Web Browsers" (2022-02-09);
  Khronos WebGL Wiki "Implementations/SafariiOS"; Khronos WebGL issue 3700 (2024-10-29).
- Apple Developer "Using alternative browser engines in the European Union" (iOS 17.4+/iPadOS 18+).
- MapLibre: v6.0.0-2 release notes and PR #7453 (2026-04-28, WebGL1 removed); MapLibre GL JS docs
  intro / FAQ / "Check if WebGL is supported" example.
- deck.gl docs: WebGL2 requirement and WebGPU "work in progress, not production ready"; `@deck.gl/mapbox`
  `MapboxOverlay` notes (deck.gl 9.4 docs).
- Monaco Editor official site compatibility statement; GitHub release v0.58.0 (2026-11-23).
- WebKit: tracking-prevention page (ITP 7-day script-writable storage deletion); WebKit blog 14403
  (2023-08-10 storage policy); bugs.webkit.org 269777 (2024-02-20), 299731 (2025-09-29),
  314551 (2026-05-11), 145998 (2015), 271002 (2024-03-14/15).
- Emscripten issue 24078 (2025-04, iOS WASM memory limits).
- W3C WebMCP Community Group Draft `https://webmachinelearning.github.io/webmcp/` (24 Dec 2026);
  implementation status `https://github.com/webmachinelearning/webmcp` (`implementation-status.md`);
  polyfill `https://github.com/webmachinelearning/webmcp-polyfill` (`@w3c/webmcp-polyfill` 0.2.2).
