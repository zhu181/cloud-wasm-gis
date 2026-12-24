# Browser persistence constraints for v1 projects (ticket #64)

Verified 2026-12-24/25 on the repository at `f0861fd` (Chromium-side facts from MDN /
mdn/browser-compat-data fetched 2026-12-24; repo behavior and byte measurements run locally
on Windows/Node v26.15.1, 2026-12-25). This note records **constraints only** — the project
schema is #78's decision.

## Verdict in one screen

- The app currently persists **only** the basemap choice and up to 8 openEO job stubs through
  `localStorage` (`src/App.tsx:46-56,862`, `src/jobs.ts:26-36,49-53,67-109`). Script text, AOI,
  search results, layers, artifacts and plugin bytes are memory-only and disappear on reload
  (`src/App.tsx:127-134,178`, `src/map/layers.ts:28,37,45`, `src/map/artifacts.ts:7`).
- The browser can store far more than this app produces today: IndexedDB, Cache Storage and OPFS
  share an origin quota measured in fractions of total disk (Chromium 60%, Firefox 10% best-effort /
  50% persistent, WebKit ~60% browser / ~15% embedded), while `localStorage` is capped at 5 MiB per
  origin. The real limits for a small project are **eviction, private mode, site-data clearing and
  origin scoping**, not raw capacity ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)).
- An NDVI PNG from the current worker is **uncompressed RGBA** (`src/worker/runner/map.ts:119-146,160-182`):
  measured 1,049,236 B (1.00 MiB) for 512×512 and 4,195,716 B (4.00 MiB) for the default 1024 px
  window. One layer fits everywhere; 8 layers at 512 px = 8,393,888 B, which no longer fits
  `localStorage` (5 MiB) and must not be base64-embedded in a small JSON store.
- **No cross-tab coordination exists.** `src/jobs.ts:97-101` is a last-writer-wins
  read-modify-write of a shared `localStorage` key; any project store open to two tabs needs a
  chosen policy (Web Locks / IndexedDB / read-only follower), not the current pattern.
- File System Access pickers (`showSaveFilePicker` / `showOpenFilePicker` / `showDirectoryPicker`)
  are **not Baseline**: Chromium desktop 86+ and Chrome Android 132+, but Firefox and Safari
  (desktop and iOS) report no support in BCD. Upload/download through `<input type="file">` and
  `<a download>` + Blob URL is the portable path and is what the app already ships
  (`src/shell/PluginPanel.tsx:19,29-30`, `src/map/download.ts:10-22`).

## 1. Storage mechanisms, quotas and lifetime

All storage below is scoped to one **origin** (scheme + host + port); changing the host or port
(for example `https://gis.zhu12345.us.ci/` vs `http://localhost:5173` vs a preview URL) starts with
empty storage. The live page is served from a single Cloudflare origin (`README.md:29-31,121-123`),
which is the one origin that can own v1 data in production.

| Mechanism | Quota / lifetime | Private mode & clearing | Worker access | Verified source (fetched 2026-12-24) |
|---|---|---|---|---|
| `localStorage` | **5 MiB per origin** (Web Storage total max 10 MiB incl. 5 MiB sessionStorage); strings only, synchronous; overflow throws `QuotaExceededError`; key/value strings are UTF-16 | Private-mode data is cleared when the last private tab closes; write can throw `SecurityError` if storage is blocked (e.g. cookies blocked) or origin invalid (`file:`, `data:`) | Not in workers (window only) | [MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria), [MDN Window.localStorage](https://developer.mozilla.org/en-US/docs/Web/API/Window/localStorage) |
| IndexedDB | Best-effort by default; shares the origin's storage bucket with Cache Storage / OPFS; can store structured-clone values including `ArrayBuffer`, `Blob`, `File`, `FileSystemHandle`; async only | Eviction/deletion removes **all origin storage together** (IDB + Cache + OPFS), not one store at a time; site-data clear deletes it | Yes | [MDN IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API), [MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria), [MDN File System API](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API) |
| Cache Storage (`caches`) | Same origin storage bucket/quota; keyed by Request/Response; intended for HTTP responses, not a general key/value project store; secure context required; rejects `SecurityError` on untrusted origins | MDN notes it "may be unavailable in private mode in Firefox"; cleared/evicted with the rest of the origin | Yes (`WorkerGlobalScope.caches`) | [MDN CacheStorage](https://developer.mozilla.org/en-US/docs/Web/API/CacheStorage) |
| Origin Private File System (OPFS) | Same origin storage bucket/quota; private to the origin, not user-visible; clearing site storage deletes it; fast in-place writes; `createSyncAccessHandle()` is **dedicated-worker only** | Subject to the same quota/eviction/clear rules; no permission prompt; not a user-visible backup | Yes; sync access handles in dedicated workers | [MDN OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) |
| File System Access handles (user-visible files) | Not browser storage: permission + handle to a real file; handles can be serialized into IndexedDB or sent via `postMessage` | Requires secure context, a user gesture for pickers, and permission checks; private-mode/unsupported-browser behavior is not a persistence guarantee | Handle use in workers is available in supporting browsers, permissions may require a transient activation from a window | [MDN File System API](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API), [MDN requestPermission](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemHandle/requestPermission) |

### Quota size by engine (for IndexedDB / Cache Storage / OPFS)

| Engine | Per-origin best-effort quota | Persistent opt-in (`navigator.storage.persist()`) | Eviction notes |
|---|---|---|---|
| Chromium (Chrome, Edge) | **60% of total disk** (quota computed from total disk, not free space) | Same 60% per origin; request is approved/denied automatically from interaction history, no prompt | Browser-wide cap **80% of total disk** across origins; when over the cap, best-effort origins are evicted least-recently-used; persistent origins are skipped ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)) |
| Firefox | `min(10% of total disk, 10 GiB)` — 10 GiB is a per-site group limit across origins | Up to 50% total disk capped at 8 TiB, not subject to the group limit; user is shown a permission popup | Best-effort data is evicted under pressure/over-quota; persistent data only by user action ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)) |
| Safari / WebKit (macOS 14+, iOS 17+) | Browser apps (Safari etc.): **~60% of total disk per origin**; embedded `WKWebView` apps: **~15%**; Home-Screen/Dock web app gets the browser-app quota | No prompt (automatic decision); `persist()` is supported from Safari 15.2 | WebKit caps across origins (80% browser apps / 20% non-browser apps); Safari's proactive eviction deletes best-effort data of origins with no user interaction in the last 7 days of browser use ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)) |
| Older Safari | Initial quota **1 GiB per origin**, then user permission prompt for more | Same model | Safari 15.2+ has `StorageManager.persist`; `estimate()` from Safari 17 (BCD) |

`navigator.storage.estimate()` is an estimate and may be padded; do not use it as an exact byte
budget ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria),
[MDN OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)).
`StorageManager.persist()` resolves `true`/`false`, is best-effort, and MDN notes it is not available
in workers even though `StorageManager` is ([MDN persist](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist)).

### Private mode and clearing traps

- Private/Incognito may apply **different quotas**, and stored data is usually deleted when private
  mode ends; `localStorage` is explicitly cleared when the last private tab closes
  ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria),
  [MDN localStorage](https://developer.mozilla.org/en-US/docs/Web/API/Window/localStorage)).
- Clearing site data deletes localStorage, IndexedDB, Cache Storage and OPFS for the origin. Eviction
  deletes the origin's data as one unit, not a subset ([MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria),
  [MDN OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)).
- Therefore "saved in the browser" is best-effort unless the data is also exported to a user-visible
  file. The existing app already treats storage failures as silent for jobs and basemap
  (`src/jobs.ts:83-89`, `src/App.tsx:51-56`), which matches this reality but also means a write
  failure cannot be noticed by the user today.
- `localStorage` is synchronous and per-origin shared by every tab; a large project blob there
  would block the main thread and race other tabs. Its 5 MiB ceiling is below one default 1024 px
  PNG layer (~4 MiB raw, ~5.6 MiB base64).

## 2. Serialization and structured-clone limits

MDN's structured clone algorithm is the contract behind IndexedDB values, `postMessage`,
`BroadcastChannel` and `history.pushState` ([MDN structured clone](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm)):

| Supported for cloning | Not preserved / throws |
|---|---|
| Primitives (except `Symbol`), `Array`, plain objects, `Date`, `RegExp`, `Map`, `Set`, `ArrayBuffer`, `DataView`, typed arrays, `Blob`, `File`, `FileList`, `ImageBitmap`, `ImageData`, `Error`/`DOMException`, `CryptoKey`, `FileSystemHandle`; cyclic graphs are allowed | Functions throw `DataCloneError`; DOM nodes throw `DataCloneError`; property descriptors, getters/setters, prototypes and class private fields are not preserved; `Symbol` values cannot be cloned |

- There is **no documented byte-size limit** in the structured clone algorithm; the practical limit
  is memory/quota. `postMessage` of an `ArrayBuffer` can transfer (detaching the sender) or copy;
  the repository's worker→main layer messages currently copy because the transfer list is not used
  (ADR-0019 consequences, `docs/adr/0019-artifacts-are-the-layers-own-bytes.md`).
- `FileSystemHandle` objects are explicitly cloneable into IndexedDB and transferable by
  `postMessage` ([MDN File System API](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API)),
  but permission is separate and can be revoked/denied.
- JSON cannot carry `ArrayBuffer`/`Blob` directly (`JSON.stringify(new ArrayBuffer(1))` is `"{}"`);
  embedding raster bytes in a JSON project requires base64, which adds ~33% characters and CPU.
  Current `ArtifactRegistry.encodeJson` stores STAC Items with 2-space pretty JSON
  (`src/map/artifacts.ts:91-93`); `toBase64` is chunked for the agent tool (`src/map/artifacts.ts:114-122`).
- The agent bridge refuses `get_artifact` when `bytes > 4 MiB` and otherwise returns base64
  (`src/agent/tools.ts:50,209-211`; cap seam `src/App.tsx:61-74`). A 512×512 NDVI PNG
  (1,049,236 B) is under it; a default 1024×1024 PNG (4,195,716 B) is **1,412 B over** the 4 MiB
  cap and is refused.

## 3. File System Access API and export/upload mechanics

### Browser support snapshot (MDN BCD `main`, fetched 2026-12-24)

`true` here means BCD's version-added value; `mirror` means it follows desktop in BCD; `false`
means no support recorded.

| API | Chrome desktop | Edge | Firefox | Safari desktop | Safari iOS | Chrome Android | Firefox Android |
|---|---|---|---|---|---|---|---|
| `showSaveFilePicker` | 86 | mirrors Chrome | false | false | mirrors Safari | 132 | mirrors Firefox |
| `showOpenFilePicker` | 86 | mirrors Chrome | false | false | mirrors Safari | 132 | mirrors Firefox |
| `showDirectoryPicker` | 86 | mirrors Chrome | false | false | mirrors Safari | 132 | mirrors Firefox |
| `FileSystemHandle.requestPermission` / `queryPermission` | 86 | mirrors Chrome | false | false | mirrors Safari | 109 | mirrors Firefox |
| `FileSystemDirectoryHandle.getFileHandle` | 86 | mirrors Chrome | 111 | 15.2 | mirrors Safari | 109 | mirrors Firefox |
| `FileSystemFileHandle.createWritable` | 86 | mirrors Chrome | 111 | 26 | mirrors Safari | 109 | mirrors Firefox |
| `FileSystemFileHandle.createSyncAccessHandle` | 102 | mirrors Chrome | 111 | 15.2 | mirrors Safari | 109 | mirrors Firefox |
| `StorageManager.persist` | 55 | mirrors Chrome | 57 | 15.2 | mirrors Safari | mirrors Chrome | mirrors Firefox |
| `StorageManager.estimate` | 61 | mirrors Chrome | 57 | 17 | mirrors Safari | mirrors Chrome | mirrors Firefox |
| `StorageManager.getDirectory` (OPFS root) | 86 | mirrors Chrome | 111 | 15.2 | mirrors Safari | 109 | mirrors Firefox |
| IndexedDB `open` | 23 | 12 | 10 | 15 (14 partial) | mirrors Safari | mirrors Chrome | 22 |
| CacheStorage `open` | 40 | 16 | 41 | 11.1 | mirrors Safari | mirrors Chrome | mirrors Firefox |
| Web Locks `request` | 69 | mirrors Chrome | 96 | 15.4 | mirrors Safari | mirrors Chrome | mirrors Firefox |

Sources: `mdn/browser-compat-data` `api/Window.json`, `api/FileSystemHandle.json`,
`api/FileSystemDirectoryHandle.json`, `api/FileSystemFileHandle.json`,
`api/FileSystemSyncAccessHandle.json`, `api/StorageManager.json`, `api/IDBFactory.json`,
`api/CacheStorage.json`, `api/LockManager.json` at
<https://github.com/mdn/browser-compat-data/tree/main/api> (raw `main` fetched 2026-12-24).
MDN labels `showSaveFilePicker` / `showOpenFilePicker` "Limited availability … not Baseline" and
"Experimental", requiring a **secure context** and **transient user activation**; dismissal throws
`AbortError`, missing activation/blocked policy throws `SecurityError`
([MDN showSaveFilePicker](https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker),
[MDN showOpenFilePicker](https://developer.mozilla.org/en-US/docs/Web/API/Window/showOpenFilePicker)).

Consequences for a desktop-first, phone-run-capable v1:

- A project "Save As"/"Open" button backed only by File System Access pickers would silently be
  absent on Firefox desktop, Safari desktop/iOS, and older Chrome Android. Any such feature needs the
  portable fallback (download/upload) or must be explicitly Chromium-desktop-only.
- OPFS + IndexedDB are the broadly available durable-ish browser stores (Chrome 86+, Firefox 111+ for
  OPFS directory handles, Safari 15.2+); synchronous OPFS writes require a dedicated worker
  (Chrome 102+, Firefox 111+, Safari 15.2+). The existing worker is a dedicated worker, so OPFS is
  reachable without a new architecture if a project store chooses it.
- `navigator.storage.persist()` has no Firefox prompt-free path; a UI that waits on it or shows a
  permanent "saved" promise is misleading. OS/browser storage pressure can still evict best-effort
  data.

### Download and upload mechanics actually in the repo

| Action | Current mechanism | Constraints / caveats |
|---|---|---|
| Export one artifact (PNG, COG/TIFF, STAC Item/ItemCollection) | `URL.createObjectURL(new Blob([artifact.data], { type }))` → hidden `<a download=filename>` click → revoke after 1 s (`src/map/download.ts:10-22`; one line per export `src/App.tsx:529-536`; ADR-0019 §3) | One file per user action, no zip/bulk (ADR-0019 §3); browser chooses save location/prompt, filename is only a suggestion (`a.download` is Baseline since March 2017 — [MDN download](https://developer.mozilla.org/en-US/docs/Web/API/HTMLAnchorElement/download)); app cannot verify whether/where the user saved it. Blob URLs require `revokeObjectURL` to release memory ([MDN createObjectURL](https://developer.mozilla.org/en-US/docs/Web/API/URL/createObjectURL_static)). No script export/import exists despite the design note (`docs/design/frontend-gis-prototype.md:130,249`). |
| Upload plugin wasm | `<input type="file" accept=".wasm,application/wasm">` → `file.arrayBuffer()` → `onAdd` (`src/shell/PluginPanel.tsx:19,29-30`) | Works without File System Access API; bytes are in worker memory only, not persisted. No project/script import path exists today. |
| `get_artifact` agent tool | Base64 JSON payload, refused above 4 MiB (`src/agent/tools.ts:50,209-211`) | Useful for small STAC Items and 512 px PNGs; not a bulk transfer path. The page download remains the escape hatch above the cap. |

Not verified here: iOS Safari's handling of `<a download>` (whether it saves directly or opens a
share/Files flow) and real-device quotas/private-mode behavior on a phone. Those are open device
checks, not assumptions to bake into the schema.

## 4. What the repository retains today, and how it is shaped

| Data | Current holder / lifetime | Repo evidence |
|---|---|---|
| Basemap id | `localStorage`, read on boot and written on select; read failure falls back to default | `src/App.tsx:46-56,162,862` |
| openEO job history | Key `cloud-wasm-gis.jobs`, JSON array of `{id, title, submittedAt}`, newest first, max 8; read/write failures silent | `src/jobs.ts:26-36,44-53,67-109`; reload test `tests/smoke.spec.ts:167-204` |
| Auth access token & backend URL | Memory only, never localStorage/IndexedDB/URL; tests assert no token in localStorage/sessionStorage | `src/App.tsx:178,789`; `docs/acceptance.md:208`; `tests/login.spec.ts:87-91` |
| Script source (`code`), AOI/bbox, search params/items, selected item, logs, plugins | React state / worker memory; not saved; reload starts from `SAMPLE_SCRIPT` and empty state | `src/App.tsx:127-162`; sample `src/editor/sample.ts:8-31`; no storage calls in `src/editor/CodeEditor.tsx` |
| Map layers (`MapLayer[]`) | React state on the main thread; each `PngLayer` keeps `url`, `bbox`, `bytes: ArrayBuffer`, provenance `item`; each `CogLayer` keeps `bytes: ArrayBuffer` and `item`; removed layers revoke blob URL and delete artifacts | `src/map/layers.ts:8,16-48`; `src/App.tsx:134,413-428,542-557`; worker `addLayer` path `src/worker/runner/ctx.ts:120-141` |
| Artifacts (`ArtifactRegistry`) | In-memory `Map<runId, Map<key, Artifact>>` plus `Map<layerId, Artifact[]>`; each layer gets its raster artifact and a pretty-printed provenance STAC Item; current search gets a pretty-printed ItemCollection; **never persists** | `src/map/artifacts.ts:1-7,34-49,91-111,150-220`; ADR-0019 §2 |
| Plugin wasm bytes | `File.arrayBuffer()` in worker memory; only plugin names listed | `src/shell/PluginPanel.tsx:14-33`; no storage call in `src/` |

Search of `src/` for storage APIs finds only the basemap and jobs `localStorage` uses
(`src/App.tsx:51,862`, `src/jobs.ts:51`, `src/jobs.ts:39` comment). There is **no** `indexedDB`,
OPFS, Cache Storage, `show*FilePicker`, `sessionStorage`, or `navigator.storage` usage in `src/`.
The design document's "localStorage autosave + export/import `.json`" is a plan, not implementation
(`docs/design/frontend-gis-prototype.md:130`), and its later-extension note also suggests project
files `.geolibre.json` instead of localStorage (`:249`).

### Registry shape worth noting for #78

- Layers are the main-thread source of truth for what is on the map (`src/map/layers.ts:1-4`), and
  artifacts are keyed within a Run by `${name}.${extension}` (`src/map/artifacts.ts:146-169`);
  a raster PNG/COG and its provenance STAC Item share `name` but differ by extension. Names are
  slugged and collisions get `-2`, `-3` (`src/map/artifacts.ts:57-84,158-169`).
- A saved project cannot simply serialize `MapLayer[]` as JSON: the layer objects contain
  `ArrayBuffer` bytes, a blob `url`, and an optional full STAC `item`. JSON drops `ArrayBuffer`
  contents; any schema must choose separate binary storage or base64 (the later adds ~33%).
- Workspace is already origin-scoped in production (`README.md:29-31`), so a persisted store will
  be wiped by a host/port change and is invisible to another deployment origin.

## 5. Representative byte sizes (measured / derived from this repo)

PNG sizes below were **measured by calling the repo's own `pngLayerPayload()`** under Node v26.15.1
on 2026-12-25 with a synthetic 512×512 NDVI Float64 image. They are content-independent because
`encodePng` writes filter-0 RGBA and `zlibStored` uses uncompressed deflate blocks
(`src/worker/runner/map.ts:119-146,160-182`).

| Representative item | Measured / estimated bytes | Derivation / caveat |
|---|---|---|
| One NDVI layer, **512×512** PNG | **1,049,236 B = 1.0006 MiB** | Measured via `pngLayerPayload`; sample script uses `size = 512` (`src/editor/sample.ts:20-22`); about 2.67 MiB if base64-encoded (1,398,984 chars) |
| One NDVI layer, **1024×1024** default window | **4,195,716 B = 4.0013 MiB** | Measured; `DEFAULT_WINDOW_SIZE = 1024` (`src/worker/runner/raster.ts:71,115`); exceeds the 4 MiB `get_artifact` cap |
| One NDVI layer, 256×256 | 262,488 B = 0.250 MiB | Measured; shows linear `(4w+1)h` growth |
| One NDVI layer at 512 px + its provenance STAC Item | 1,049,236 B + ~33,600 B ≈ **1.08 MB** | PNG measured; Sentinel-2 Item pretty-printed 2-space ~33.6 KB (below) |
| One STAC Item (Earth Search Sentinel-2 L2A) | **~20.9 KB compact / ~33.6 KB pretty-printed** | Live POST search 2026-12-25 returned 3 items of 22,464–22,482 B server JSON (server spacing); pretty-printed per app `encodeJson` is 33,600–33,620 B |
| One 3-item search ItemCollection artifact | **118,403 B ≈ 115.6 KiB** pretty-printed | Built by app's `itemCollectionJson` shape from the live 3-item response; 67,469 B compact |
| One 18-item search artifact (estimate) | **~710 KB ≈ 0.68 MiB** pretty-printed | Scale from the measured 3-item pretty size; actual item sizes vary by collection/assets |
| One openEO result COG (measured example) | **30,228 B per asset** | `research/cdse-result-bytes.md:1-35`, measured 2026-12-08 for a 0.01° NDVI job; 8 assets ~242 KB |
| One COG from spike B01 | **2.15 MiB** | `docs/acceptance.md:130`; a COG layer can be orders of magnitude larger than a 512 px PNG |
| Multi-layer example: 3 NDVI layers @512 + 3 provenance Items + one 18-item search | 3×1,049,236 + ~3×33,600 + ~710,000 ≈ **3.86 MiB** | Sum of above; one search artifact per Run |
| 8 NDVI layers @512 (no provenance/search) | **8,393,888 B = 8.005 MiB** | Measured per-layer ×8; exceeds 5 MiB `localStorage` even before metadata/base64 |
| openEO job history at `MAX_JOBS = 8` | **993 B** compact JSON for 8 representative stubs (one stub ~125 B) | Constructed from `StoredJob` shape (`src/jobs.ts:31-36`); negligible vs any quota |

Memory note: these are payload sizes; `postMessage`/structured clone currently copies worker→main
layer payloads (no transfer list yet; ADR-0019), and the page retains each PNG as both a Blob URL
and `layer.bytes` (same `ArrayBuffer` reference; the Blob may hold another copy in browser
implementation). Base64 for the agent tool adds ~33% string size.

## 6. Multi-tab and same-origin conflicts

- `localStorage` is shared by all same-origin tabs; a write in one document fires a `storage` event
  in **other** documents, not the writer ([MDN StorageEvent](https://developer.mozilla.org/en-US/docs/Web/API/StorageEvent)).
  The current job history does a read-modify-write with no lock: two tabs submitting simultaneously
  can each read the old list and the second write can drop the first tab's job (`src/jobs.ts:97-101`).
- Web Locks (`navigator.locks.request`) coordinates same-origin tabs/workers (exclusive by default,
  shared/ifAvailable/steal options) and is supported Chrome 69+, Firefox 96+, Safari 15.4+
  ([MDN Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API); BCD above).
  BroadcastChannel (same-origin named channels, structured-cloneable messages) and `storage` events
  are available for notifying other tabs; none of these are used for project state today.
- IndexedDB transactions are the usual multi-tab store, but two tabs with separate in-memory
  `ArtifactRegistry`/`MapLayer[]` states will still need a single-writer policy or change
  notification; there is no such mechanism in the repo now.
- OPFS sync access handles are worker-only and in-place writes are fast, but two tabs can still
  target the same origin files; a lock/lease (Web Locks) or one-tab-owns-project rule is a design
  decision for #78, not something the platform gives for free.
- Browser storage is per origin, not per tab; a private window and a normal window generally do not
  share persisted state, and clearing site data while another tab is open invalidates both tabs'
  assumptions. Any future in-memory registry must tolerate its backing store disappearing.

## 7. Constraints and traps to hand to #78

1. **Decide what "persisted project" means before choosing a store.** Script/AOI/search metadata
   is small (a few KB); retained raster layers are ~1 MiB per 512 px NDVI layer and potentially
   many MiB per COG. Storing bytes needs IndexedDB/OPFS (or a user file), not localStorage/JSON.
2. **Current PNG encoder is uncompressed.** Any size estimate based on "a PNG is maybe 100–300 KB"
   is wrong for this repo: 512 px is 1,049,236 B, 1024 px is 4,195,716 B
   (`src/worker/runner/map.ts:119-146,160-182`). If #78 wants compact stored layers, improving the
   encoder is a separate change with its own test.
3. **`localStorage` is only for tiny convenience state.** It is synchronous, 5 MiB/origin, string-only,
   shared across tabs, and fails silently in private mode. Existing jobs/basemap use it correctly;
   a project payload should not.
4. **Export must stay portable.** FSA pickers are Chromium-only in practice (desktop 86+,
   Chrome Android 132+; no Firefox/Safari/iOS support in BCD). The shipped download/upload mechanics
   (`<a download>` + Blob; `<input type=file>` + `arrayBuffer()`) work everywhere but give the app no
   write access to a chosen path and no confirmation of where a download landed.
5. **"Saved" is best-effort unless exported.** Quotas are disk-derived and huge for small projects,
   but eviction (Chrome LRU under 80% browser cap, Firefox pressure/group limits, Safari 7-day
   no-interaction deletion), private mode, and site-data clearing can all wipe the whole origin.
   `persist()` is optional/best-effort and prompts in Firefox.
6. **Multi-tab policy is unaddressed.** The one existing persisted store (`cloud-wasm-gis.jobs`)
   has a read-modify-write race; any project store needs a decision (Web Locks, IDB transactions,
   BroadcastChannel sync, or one-tab-only) and a migration story for existing storage keys.
7. **Origin lock-in.** Changing host/port/scheme creates an empty store; production is a single
   Cloudflare origin (`README.md:29-31`), while dev/preview/localhost are distinct. A user opening
   the same project on another origin sees no local data unless it was exported/imported.
8. **No schema chosen here.** Whether a project persists the script + AOI + search references only,
   layer bytes (IDB/OPFS), or a single exportable JSON (with binary/base64 trade-off) is left to
   #78; this ticket's evidence only bounds the costs and failure modes of each choice.
