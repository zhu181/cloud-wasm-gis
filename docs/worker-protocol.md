# Worker protocol and `src/` layout

Status: **spec** (resolves #11). Normative for M1 implementation tasks; the pinned contract it serves is `docs/ctx-api.md` (pinned v1). Constrained by ADR-0004 (one long-lived worker, serial scripts, zero-copy transfer), ADR-0006 (`new Function` sandbox in the worker), and ADR-0008 (Vite+ is the only toolchain: no bespoke npm scripts).

---

## 1. Directory layout for `src/`

```
src/
├── main.tsx                    # entry; mounts <App/>
├── App.tsx                     # app shell (existing; grows the M1 layout below it)
├── index.css
├── backend-config.ts           # runtime config.json discovery (existing; ADR-0011)
├── token.ts                    # in-memory token store helpers (existing; ADR-0010)
│
├── shell/
│   ├── LoginPanel.tsx          # (moved from src/ root; unchanged behaviour)
│   ├── LayerPanel.tsx          # layer list; renders one row per acked LayerHandle
│   └── RunConsole.tsx          # log/progress pane for the active run
│
├── map/
│   ├── MapView.tsx             # MapLibre mount; imperative controls in useEffect
│   ├── controls.ts             # StacSearchControl & co (maplibre-gl-components)
│   ├── layers.ts               # main-thread layer registry: layerId → map source/layer
│   └── render.ts               # byte→layer adaptations: COG→COGLayer (deck.gl via
│                               # MapboxOverlay), PNG→image source, GeoJSON→GeoJSON source
│
├── editor/
│   ├── ScriptEditor.tsx        # Monaco mount; text state + localStorage autosave
│   ├── monaco.ts               # ts.worker wiring + ctx.d.ts extraLib (see §4)
│   └── ctx.d.ts                # hand-maintained script-facing types (see §4)
│
└── worker/
    ├── protocol.ts             # THE message union (see §2); shared by both sides
    ├── script-worker.ts        # `?worker` entry: wasm init, run queue, sandbox
    ├── runner/
    │   ├── ctx.ts              # assembles the ctx object from the parts below
    │   ├── stac.ts             # ctx.stac (§2 of ctx-api.md)
    │   ├── raster.ts           # ctx.raster: CogStream range loop + GeoTiffReader
    │   ├── vector.ts           # ctx.vector
    │   ├── run.ts              # ctx.run + ctx.plugin (V1ToolId allowlist, /work)
    │   ├── openeo.ts           # ctx.openeo (@openeo/js-client, pasted token)
    │   ├── map.ts              # ctx.map: emits `layer` messages, awaits acks
    │   ├── log.ts              # ctx.log: 10 Hz progress throttle, log fan-out
    │   ├── errors.ts           # CtxError + toCtxError normalisation (ctx-api §9)
    │   └── sandbox.ts          # new Function("ctx", code) + shadowed globals (ADR-0006)
    └── wasm.ts                 # geolibre-wasm load (main + tools binaries, tools lazy)
```

Integration rules:

- `src/LoginPanel.tsx`, `src/token.ts`, `src/backend-config.ts` are **kept, not rewritten**; they move under the layout as shown (`LoginPanel.tsx` → `shell/`) with import-path updates only. `tests/token.test.ts` and the rest of `tests/` stay at the repo root — that is the existing convention and Vitest's configured location; worker-protocol unit tests land there too (`tests/protocol.test.ts`).
- `src/worker/protocol.ts` is the **single source of the wire format**: `script-worker.ts` and the main-thread bridge both import it. It must stay dependency-free (no imports beyond type-only ones) so it can be type-checked on both sides of the boundary.
- The main→worker bridge lives in `worker/` too, not `map/`: the map owns rendering, not transport. Concretely `worker/script-worker.ts` is instantiated by a small hook (`useScriptWorker`) in the shell; no component imports the worker directly.
- wasm loading goes through `worker/wasm.ts` exclusively; Vite must keep `geolibre-wasm` out of `optimizeDeps` (already flagged in the design doc §6).

---

## 2. The postMessage protocol

One message union, defined once in `src/worker/protocol.ts`. Every message carries a `runId` (uuid generated main-side; the worker echoes it) except lifecycle messages. Protocol version travels on `ready`.

```ts
export type RunId = string;

/** Main → worker. */
export type ToWorker =
  | {
      type: "init";
      accessToken: string | null; // pasted openEO token, memory-only
      backendUrl: string | null; // optional thin backend (ADR-0011)
    }
  | { type: "openEOConnect"; runId: RunId; token: string } // re-connect with a fresh token
  | { type: "run"; runId: RunId; code: string }
  | { type: "plugin"; name: string; wasm: ArrayBuffer }   // upload, transferred, kept per worker
  | { type: "cancel"; runId: RunId }
  | { type: "layerAdded"; runId: RunId; layerRequestId: string; layerId: string }
  | { type: "fitDone"; runId: RunId; fitRequestId: string };   // sent after the map moved, not on receipt

/** Worker → main. */
export type FromWorker =
  | { type: "ready"; protocol: 1 }
  | { type: "pluginStarted"; runId: RunId; tool: string } // arms main's _start watchdog
  | { type: "progress"; runId: RunId; fraction: number; label?: string }
  | { type: "log"; runId: RunId; level: "debug" | "info" | "warn" | "error"; message: string; data?: unknown }
  | { type: "layer"; runId: RunId; layerRequestId: string; payload: LayerPayload; item: StacItem; name: string; style?: unknown }
  | { type: "fit"; runId: RunId; fitRequestId: string; bbox: BBox; padding?: number; maxZoom?: number }
  | { type: "result"; runId: RunId; item: StacItem; stdout: string[]; durationMs: number }
  | { type: "error"; runId: RunId; error: ErrorPayload };
```

```ts
type LayerPayload =
  | { kind: "cog"; bytes: ArrayBuffer }            // → deck.gl COGLayer (MapboxOverlay)
  | { kind: "png"; png: ArrayBuffer; bbox: BBox }  // → MapLibre image source
  | { kind: "geojson"; fc: GeoJSONFeatureCollection };

interface ErrorPayload {
  code: CtxErrorCode;      // the ctx-api.md §9 union, incl. "CANCELED"
  message: string;
  hint?: string;
  cause?: string;          // stringified original, for the console pane only
}
```

Semantics, per message:

| Message | Contract |
|---|---|
| `init` | Sent once after `ready`, and re-sent whenever main learns something new (a pasted token, a backend discovered after spawn). Delivers the pasted openEO token (ADR-0010) and the optional backend URL (`docs/thin-backend.md` §3) that `ctx.raster` uses to reach CORS-closed CDSE assets. Both live in main's memory only — replayed by the client's handshake after a worker replacement, never persisted. |
| `openEOConnect` | Script-independent token refresh; resolves as an empty `result` for that `runId`. |
| `run` | The only entry point for user code. The worker enforces **serial** execution (ADR-0004): a second `run` while one is active is not queued — it is rejected immediately with `error { code: "INTERNAL", hint: "a run is already active" }`; the UI keeps the run button disabled until `result`/`error`. |
| `plugin` | Uploads one `.wasm` for `ctx.plugin.run`, as `{ name, wasm }`. The buffer is transferred; the worker keeps it for its lifetime and drops it on restart, so main re-sends every upload (from its own copy) in the handshake after a respawn. |
| `cancel` | Cooperative for scripts (`ctx.checkCancel()` per ctx-api §7): the worker sets the cancel flag, and the run terminates via the normal paths — a `result` if it finished first, otherwise `error { code: "CANCELED" }`. Layers already acked stay on the map. For plugins (WASI `_start` is synchronous) the runner escalates to `worker.terminate()`; see *Worker death* below. |
| `layerAdded` | The ack for a `layer` request; see §3. |
| `fitDone` | The ack for a `fit` request; the promise stays pending until it arrives (see the `fit` row). |
| `pluginStarted` | Sent immediately before a plugin's `_start`. `_start` is one synchronous call that no message can interrupt, so this is main's only chance to arm a wall-clock watchdog (`PLUGIN_BUDGET_MS`, default 30 s). It also marks the run as `pluginRunning`, which is what makes `cancel` escalate. |
| `progress` | `fraction` ∈ [0,1]; already throttled to 10 Hz inside `log.ts` (ctx-api §9). No streaming frames beyond this; backpressure is not needed at v1 scale because runs are serial and the channel is main→UI only. |
| `log` | `data`, if present, is normalised to JSON-safe values before posting: `ArrayBuffer`, typed arrays and `DataView` become plain number arrays, so log data is never transferred or detached, and anything still not structured-cloneable falls back to a JSON string. |
| `layer` | A `ctx.map.addLayer(...)` call. `layerRequestId` correlates the ack. The worker **keeps the promise pending** until `layerAdded` arrives (or the run ends). |
| `fit` | A `ctx.map.fit(...)` call: a viewport change, so only numbers cross. `fitRequestId` correlates the ack, and the worker **keeps the promise pending** until `fitDone` arrives (or the run ends). Absent `padding`/`maxZoom` mean the ctx-api §3b defaults (48 px, 14). The viewport is main's: a human who pans away mid-run is not fought, and the ack reports the move that happened, not a guarantee that the camera stays there. |
| `result` | Terminal success. `item` is the ADR-0005 normalisation of the run's final output; `stdout` is the merged tool/stdout array for the console pane. |
| `error` | Terminal failure. Exactly one of `result`/`error` arrives per `runId`; after either, the run is over and the next `run` is accepted. |

**Worker death.** After a budget overrun, a crash, an out-of-memory run, or cancel escalation the worker is terminated (ctx-api §10
rule 6). Main detects it (`worker.onerror` / an `error` carrying `oom: true` / no `ready` on restart) and **synthesises** the
terminal message locally: `error { code: "PLUGIN_TRAP", message: "worker crashed — layers already on the map stay; re-run your
script for anything it had not finished", hint: "the worker was replaced; the wasm kernel reloads on the next run" }` (or
`code: "CANCELED"` if a cancel was pending), then recreates the worker, re-sends `init` and all uploaded plugins. Two cases do
not synthesise anything: an **idle** death (#71) — no run to blame, so the worker is simply replaced before the next `run` — and
an **OOM** the worker already reported, which arrives as `error { code: "QUOTA", message: "worker ran out of memory — history
preserved", oom: true }`; main delivers that message and then replaces the worker. A plugin that merely *traps* does not kill the worker — the trap is caught and returned in `PluginResult.trap` (ctx-api §5); only a `_start` that never returns, an OOM, or an explicit cancel ends the worker. The ~24 MB wasm reload is the accepted cost (ADR-0004).

### Transferables

Rules, in force for every message in the union:

1. **Transferred, both directions:** every `ArrayBuffer` inside a payload. Both senders build the transfer list explicitly with the same walker — `worker.postMessage(msg, collectBuffers(msg))` on the main thread (`worker/client.ts`), and `scope.postMessage(msg, buffers)` after that same walk in the worker bus (`worker/script-worker.ts`) — and pass the list only when it is non-empty. `collectBuffers` walks the payload and returns the buffers; a unit test in `tests/protocol.test.ts` asserts every `ArrayBuffer` reachable from a message shape is collected, and a real-bus test asserts both `layer` payload kinds reach the worker's post function with their buffer in the transfer list (a missed one degrades to a structured clone — silently slow, so it is tested, not hoped away; the bus test is what keeps the worker's send path from going un-wired again).
2. **Never a typed-array view at the boundary.** Plain `Float64Array` (or any view) is **not** sent and **not** listed as a transferable: transferring `view.buffer` would detach memory the worker side may still hold (`RasterHandle.transform` outlives the send), and structured-cloning a view silently copies the whole slab. This is the protocol-level restatement of `docs/ctx-api.md` §0: *"anything crossing to a renderer is a whole buffer."* Concretely: `LayerPayload` fields are `ArrayBuffer` plus explicit dimensions; the receiving side (only `map/render.ts`) re-wraps into views over the buffer where a consumer needs one. Inside the worker, the `ctx` contract's `Float64Array` returns (`RasterWindow.values`, `readBand`) are unaffected — the rule starts where a message is built.
3. **Strings, STAC items, GeoJSON, numbers** cross as normal structured-clone values, never transferred.

**Ownership follows the transfer in both directions.** Main→worker, `plugin` bytes are transferred and the worker keeps its copy for its lifetime; main keeps its own copy to replay after a respawn. Worker→main, `ctx.map.addLayer` **consumes** the `ArrayBuffer` it is handed: the call takes ownership, the buffer is detached inside the worker's `post` — the `layer` message goes out with the buffer in its transfer list, before `layerAdded` acks — and it is therefore already gone, not detached on resolve; the worker must not clone at the boundary. A script that draws the same bytes twice gets `INVALID_INPUT` with the cause named — *"these bytes were already handed to addLayer; load them again"* — raised when the layer is built, rather than an empty payload posted to a decoder.

`ctx.map` mutation batching (ctx-api §11, second bullet): **not batched.** Each `addLayer` call emits its `layer` message immediately; MapLibre coalesces renders on its own animation frame anyway, and the design doc pins that intermediates are never auto-stacked — the script decides what lands on the map. Revisit only if a run produces tens of layers in one tick.

---

## 3. State ownership

The two sides are peers with disjoint state; nothing is duplicated except the token, which is *passed*, not owned, by the worker.

| State | Owner | Notes |
|---|---|---|
| openEO access token | **Main** (memory only) | ADR-0010. Worker receives it via `init`/`openEOConnect`; never writes it anywhere; `disconnect()` just makes the worker forget its copy. |
| Backend config | **Main** | Discovered by `backend-config.ts`; the worker's openEO client takes the token, not the discovery logic. |
| Editor text, autosave, script export/import | **Main** | localStorage autosave lives with the editor; the worker only ever receives the code string. |
| Run history / console pane / progress display | **Main** | Built purely from `log`/`progress`/`result`/`error` messages; the worker keeps no history. |
| Map view, sources, layers | **Main** | MapLibre instance and the layer registry (`map/layers.ts`) live here exclusively. |
| wasm kernel, handles, memory budget | **Worker** | `RasterHandle`/`CogBytes` counting (ctx-api §9) is invisible to main; at run end the worker disposes everything (ctx-api §10 rule 5). |
| Run queue / cancellation state / openEO job handles | **Worker** | Serial, one active run (ADR-0004). openEO `JobHandle` state machines live in the worker too. |

**Layer-handle flow.** `ctx.map.addLayer(name, imageOrBytes, opts)` inside a script resolves with the layer id like this:

```
script:  await ctx.map.addLayer("SCL", cogBytes)                 // or an image + opts.bbox
worker:  layer      { runId, layerRequestId: L1, payload: { kind: "cog", bytes } [transfer], item, name }
main:    map/render.ts hands the bytes to a deck.gl COGLayer; map/layers.ts registers layerId
main:    layerAdded { runId, layerRequestId: L1, layerId: "lyr_7" }         [no transfer]
worker:  resolves the script's promise with "lyr_7"
```

- The `layer` payload is chosen on the worker by the argument: an `ArrayBuffer` becomes `cog` **verbatim**
  (transferred, never decoded there — main-side deck.gl tiles it from the file's own georeferencing), while a
  `MapImage` becomes `png` (the worker colour-maps and encodes it; main mounts it as a MapLibre image source at
  `bbox`, which is therefore mandatory). A COG layer's provenance `item.bbox` is whatever the script passed as
  `opts.bbox` and `[0,0,0,0]` when it passed none: reading the header to fill it would pull the lib wasm for a
  field nothing downstream reads.
- `@deck.gl/mapbox` and `@developmentseed/deck.gl-geotiff` are imported lazily on the first COG layer and never
  in the first paint (they would roughly double the initial bundle for a feature most runs do not touch).

- The `LayerHandle` is an **opaque id**, not a reference: wasm memory stays in the worker, map objects stay on main; the handle is only a correlation key for `ctx.map.removeLayer(id)` (which follows the same request/ack shape) and for the layer panel's remove buttons (main-side registry lookup, then a `removeLayer` command if the worker must forget it too).
- If the run is cancelled after some `layerAdded` acks, those layers stay (ctx-api §7); pending, unacked `layer` requests at
  cancel time are dropped and their promises reject with `CANCELED` — immediately on `cancel` (#71), and again for whatever is
  still pending when the run ends for any other reason (`result`/`error`). A script that hands the promise off without awaiting
  it never sees an unhandled rejection: the ack carries a no-op handler of its own, and the script's `await` still observes the
  rejection.
- Attribution is preserved end-to-end because the `layer` message carries the ADR-0005 `item`; the layer panel shows provenance from main-side state, never by asking the worker.

---

## 4. `ctx.d.ts`: location, authoring, and Monaco resolution

**Location:** `src/editor/ctx.d.ts` — one ambient declaration file, hand-maintained.

**Decision: hand-maintained, not emitted.** The pinned surface is small and frozen — `ctx-api.md` v1 is five grouped interfaces plus the shared types, all of which are already written out in full in that document — so an emission pipeline would buy automation for content a human has already transcribed once, and it would have to be *re-run and trusted* on every contract edit. The alternative (generating from these markdown/declaration blocks) requires a bespoke script, and ADR-0008 forbids exactly that: the toolchain is `vp`, and a build step the one CLI doesn't own is drift by construction. Hand maintenance has a real failure mode — the file silently drifting from the pinned doc — so it is paid down with a **drift-guard test** instead of a generator: `tests/protocol.test.ts` (or a sibling `tests/ctx-types.test.ts`) reads `docs/ctx-api.md` and `src/editor/ctx.d.ts` and asserts every pinned member and type name appears in both directions; `vp test` runs it in CI, so drift breaks the build like any other defect. If v2 ever grows the surface beyond what a human tracks comfortably, an emitter becomes its own ADR — this spec does not pre-commit to it.

**Monaco resolution.** Monaco does not discover `ctx.d.ts` from the filesystem; the ts.worker's language service is fed it explicitly. Vite inlines the file as a raw string (`import ctxTypes from "./ctx.d.ts?raw"` in `editor/monaco.ts`), and that string is registered twice:

```ts
monaco.languages.typescript.javascriptDefaults.addExtraLib(ctxTypes, "file:///ctx.d.ts");
monaco.languages.typescript.typescriptDefaults.addExtraLib(ctxTypes, "file:///ctx.d.ts");
```

plus `compilerOptions` set so the default lib is included and diagnostics surface in the editor. The same file is imported **type-only** by `worker/runner/ctx.ts`, so the completion surface the user sees and the implementation surface the worker enforces are checked against one declaration file — the strongest cheap guarantee that autocomplete never promises something the runtime does not ship. The editor runs JavaScript (not TS), which is why both language defaults get the extraLib.
