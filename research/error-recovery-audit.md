# Error, cancellation and worker-recovery audit (answers #65)

Scope: claimed contract `docs/ctx-api.md` §7 (cancellation), §9 (errors + memory), §10 (invariants) and
`docs/worker-protocol.md` §2–§3 ("Worker death", transfer, state ownership), checked against the
implementation at `f0861fd` (`src/worker/`, `src/worker/runner/`, `src/App.tsx`, `src/shell/`) and the
unit + Playwright suites. This is evidence for #71 (define the v1 error, recovery and test bar); it does
not choose that bar.

Note on paths: the ticket names `src/api/`; **no `src/api/` directory exists** at `f0861fd`. The API
surface lives in `src/worker/runner/` (`ctx.ts`, `kernel.ts`, `raster.ts`, `openeo.ts`, `stac.ts`,
`plugin-api.ts`, `errors.ts`, `map.ts`), with the worker entry in `src/worker/script-worker.ts` and the
main-thread client in `src/worker/client.ts`.

Method: read the contract docs and every implementation file in the call chain; ran
`grep -n` over `tests/` for each code literal, `cancel(`, `worker-phase`, `WorkerStatus`; inspected
`git log --oneline -150` and `gh issue list --state all --limit 60`. Commands were read-only. No test run
was performed in this audit; coverage claims are from reading the test sources.

## 1. Contract in one page

- **Cancellation (§7, `docs/ctx-api.md:448-465`).** `checkCancel()` is called by the runtime before
  every promise resolves into user code and must be called by the script inside loops
  (`docs/ctx-api.md:457`). A cancel throws `CtxError { code: "CANCELED" }`; partial layers already
  committed via `ctx.map` stay on the map (`docs/ctx-api.md:459`). WASI plugins are **not** cancellable:
  main enforces a 30 s wall-clock budget by `worker.terminate()` and re-initialising the worker; "a
  cancelled plugin yields `code: -1`, `trap: "terminated"`" (`docs/ctx-api.md:462-464`).
- **Errors (§9, `docs/ctx-api.md:472-518`).** 13 `CtxErrorCode`s (`docs/ctx-api.md:476-477`):
  `INVALID_INPUT, NOT_FOUND, NETWORK, RANGE_UNSUPPORTED, DECODE, TOOL_FAILED, PLUGIN_TRAP, OPONEO_AUTH,
  QUOTA, CANCELED, INTERNAL, UNSUPPORTED, EMPTY_RESULT`. Mandatory normalisation at package boundaries
  (`docs/ctx-api.md:499`); mapping table: range/200 → `RANGE_UNSUPPORTED`, TIFF parse → `DECODE`, wasm
  trap → `PLUGIN_TRAP`, exitCode ≠ 0 → `TOOL_FAILED` with stdout, storage refusal → `QUOTA`
  (`docs/ctx-api.md:511-513`). Memory budget 512 MiB counts live `RasterHandle`s + `CogBytes`, exceeding
  it throws `QUOTA` (`docs/ctx-api.md:515-518`).
- **Seven invariants (§10, `docs/ctx-api.md:520-531`).** (1) every Promise resolved into user code after
  `checkCancel()`; (2) return carries the item; (3) bytes are `ArrayBuffer`; (4) every package call
  wrapped in `toCtxError` / no raw string escapes; (5) every wasm handle disposed at run end, cancelled
  or not; (6) worker **replaced** after plugin trap, OOM or `terminate()`; (7) tool allowlist →
  `UNSUPPORTED`, `--output` injection, file tool with no output → `EMPTY_RESULT`.
- **Plugin trap vs worker death (§5, `docs/ctx-api.md:331-350`; §7 `:462-464`; protocol `:115`, `:126`).**
  - A plugin that merely traps: caught, reported as a **result** (`code`, `trap`, `files`, `item`), no
    worker restart; only an instantiation failure raises `PLUGIN_TRAP` (`docs/ctx-api.md:342-350`).
  - Budget overrun / crash / cancel escalation: worker terminated; main synthesises terminal
    `error { code: "PLUGIN_TRAP", message: "worker terminated", hint: "wasm kernel reloading" }` or
    `CANCELED` if cancel pending, spawns a new worker, re-sends `init` and all uploaded plugins
    (`docs/worker-protocol.md:126`).
  - Pending unacked `layer` requests at cancel time are dropped and their promises reject `CANCELED`;
    already-acked layers stay (`docs/worker-protocol.md:176`).
  - Second `run` while one is active is rejected immediately `INTERNAL`, hint "a run is already active"
    (`docs/worker-protocol.md:113`).

## 2. The 13 CtxErrorCodes — production → envelope → ctx → UI

Envelope shape: `ErrorPayload { code, message, hint?, cause?: string }` (`src/worker/protocol.ts:81-86`);
`script-worker.ts` stringifies `cause` (`src/worker/script-worker.ts:129-145`); `ctx` throws the
`CtxError`; the main thread's `App.tsx` renders only `message — hint`, never `code` or `cause`
(`src/App.tsx:469-480`).

| Code | Produced in implementation (file:line) | Propagates as CtxError to script? | Behavioral test producer/consumer |
|---|---|---|---|
| `INVALID_INPUT` | `errors.ts:29-30` helper; `ctx.ts` PNG bbox/size (`:118-130`), `map` fit; `stac.ts:35-39` (bbox), `:130` (limit); `kernel.ts:215,294-299`; `raster.ts:442-452,459-463,629-634,644-717`; `openeo.ts:158-162,237-260`; `plugin-api.ts:52,63-68,95`; `plugin.ts` invalid name | yes | yes — many unit + Playwright (e.g. `tests/raster-open.test.ts`, `tests/kernel.test.ts:215`, `tests/plugin.test.ts:151-167`) |
| `NOT_FOUND` | only `errors.ts:32-33` helper, used by `stac.ts:90` (`resolveAssetHref`) | yes | **no behavioral test** (only type-drift in `tests/ctx-types.test.ts`) |
| `NETWORK` | `errors.ts:35-36`; `kernel.ts:72-80` fetch/asset; `openeo.ts:111-124`; `stac.ts:148-165`; `range-source.ts:40-41,50`; `raster.ts:509-513` | yes | **no producer test** — `tests/protocol.test.ts:78` only uses `NETWORK` in a payload-shape fixture; grep finds no producer assertion in raster/stac/range tests |
| `RANGE_UNSUPPORTED` | `errors.ts:38-39`; `range-source.ts:43-48` (HTTP 200 to a Range request) | yes | **no producer test** — only a `toCtxError` passthrough sample in `tests/ctx-errors.test.ts:8`; `tests/raster-network.test.ts` is a skipped-unless-`RUN_NETWORK_TESTS=1` Earth Search chain and does not assert this code |
| `DECODE` | `errors.ts:41-42`; `raster.ts:256` (windowFromTiff), `:308` (windowFromBytes fallback), `:476` (bandValues), `:556` (window load), `:577` (open), plus `writeCOG` decode? (`writeCOG` encodes only) | yes | partly — `tests/raster-open.test.ts:96` asserts `DECODE`; no producer test for window/band read decode paths |
| `TOOL_FAILED` | `kernel.ts:99-102,126-129` (load/ensureLib), `:237-242` (guest trap), `:250-256` (exitCode ≠ 0 + stdout) | yes | yes — `tests/kernel.test.ts:121,135` (non-zero exit hint; bare string trap) |
| `PLUGIN_TRAP` | `plugin-api.ts:90-96` (instantiation failure); `client.ts:99` (worker error while active), `:137-143` (30 s watchdog kill); worker death synthesis (contract) | thrown only for instantiation; trap returns a `PluginResult`, not a rejection | yes for instantiation/trap/kill — `tests/plugin.test.ts:186-213`, `tests/client.test.ts:85-156` |
| `OPONEO_AUTH` | `openeo.ts:56-60,71,116,189` (expired token; 401/403 clears session; disconnect) | yes | yes — `tests/openeo.test.ts:97,127` |
| `QUOTA` | `errors.ts:44-45`; `raster.ts:465-470,515-519,582-593,718-722,739-743` (memory budget) | yes | yes — `tests/raster-open.test.ts:131-140`, `tests/raster-writecog.test.ts:219-228` |
| `CANCELED` | `ctx.ts:66-73` `checkCancel`; `client.ts:122-130` (plugin cancel/respawn); `raster.ts` pre-checks | yes | yes for cooperative + plugin cancel (`tests/protocol.test.ts:321-336`, `tests/client.test.ts:158-179`, `tests/raster-open.test.ts:131-140`); **no test for pending layer/fit ack** |
| `INTERNAL` | `script-worker.ts:129,177-186` (uncaught error / second run), `openeo.ts:71` (unknown status), `:237-241` (no job id) | yes | partly — `tests/protocol.test.ts:303-319,356-366` |
| `UNSUPPORTED` | `kernel.ts:212-218` | yes | yes — `tests/kernel.test.ts:67` |
| `EMPTY_RESULT` | `kernel.ts:257-263,318-323` | yes | yes — `tests/kernel.test.ts:146` (file tool); raster_calculator empty case not directly tested |

Observations:
- `toCtxError` behaviour is tested only with 4 synthetic inputs (`tests/ctx-errors.test.ts:5-36`): CtxError
  passthrough, Error wrap, string throw, object stringify. There is no table-driven test asserting each
  of the 13 codes, its hint, or its `cause`.
- Seven codes are constructed inline rather than via helpers (`CANCELED`, `TOOL_FAILED`, `PLUGIN_TRAP`,
  `OPONEO_AUTH`, `INTERNAL`, `UNSUPPORTED`, `EMPTY_RESULT`); `errors.ts` exports helpers only for six
  codes (`errors.ts:29-45`). `cause` is **not** populated on many mapped errors (e.g. `rangeUnsupported`
  in `range-source.ts:44-48` has no cause; `quotaError`, `notFound`, `networkError` helpers pass no
  cause), while §9 declares `cause?: unknown // always populated for package errors`
  (`docs/ctx-api.md:482`) and the `toCtxError` sample does populate it (`docs/ctx-api.md:504-507`).
- `plugin.ts` returns a trap as `{ code: -1, trap, files, item }` (`plugin.ts:88-138`); it never throws
  `PLUGIN_TRAP` for a trap, consistent with §5/§349. But `plugin-api.ts:115` computes
  `code: outcome.trap === null ? outcome.code : -1` and never produces `trap: "terminated"` because a
  terminated worker never returns a message at all — §7's "cancelled plugin yields `code: -1,
  trap: "terminated"`" (`docs/ctx-api.md:463-464`) is **not reachable** through the current client
  (the run instead rejects `CANCELED`). A contract divergence to decide.

## 3. Gap / risk table (contract clause → implementation → test coverage → gap)

| Contract clause | Implementation | Existing coverage | Gap / risk |
|---|---|---|---|
| §10.1, §7: promise resolves into user code only after `checkCancel()` (`ctx-api.md:457,522`) | `checkCancel` is called in `map.addLayer` before/after ack (`ctx.ts:89,113`), `fit` before/after ack (`:138,144,168`), `kernel.run` pre/post tool (`kernel.ts:223,243`), `raster.open/load/bandValues/writeCOG` pre-calls (`raster.ts:457,472,520,725,732`), `stac.search` before/after fetch (`stac.ts:124,156`), `openeo.call/submit` at start (`openeo.ts:103,221`), `plugin.run` start (`plugin-api.ts:46`) | Cancellation tests cover kernel tool pre/post (`tests/kernel.test.ts:156`) and loop cooperative cancel (`tests/protocol.test.ts:321-336`) | **Gaps:** no `checkCancel()` after `await` in `openeo.call` (response + `response.json()`), `status/logs/result/collections/connect`; no post-`res.json()` check in `stac.search`; `listTools` has no check (`kernel.ts:281-284`); `plugin.run` has no post-`await runPlugin`/post-`boundsOfFirstCog` check (`plugin-api.ts:84-112`); `raster.load` checks after arrayBuffer but not between fetch and ok (`raster.ts:481-522`); `windowFromTiff` has no post-read check. Also `AbortSignal` is passed to stac/raster/range-source, **not to openEO fetch** (`openeo.ts:110`), so cancel cannot abort an in-flight openEO request; it resolves later with no check. |
| §10.4, §9: normalize every package call; no raw string escapes (`ctx-api.md:499,525`) | `toCtxError` at worker catch (`script-worker.ts:129`), lib/kernel fetch/load (`kernel.ts:72-129`), raster fetch (`raster.ts:509-513`), decoders mostly, openeo call fetch (`openeo.ts:111-112`), range source (`range-source.ts:40-41`) | `tests/ctx-errors.test.ts:5-36`; `tests/raster-open.test.ts:96`; per-code tests listed in §2 | **Raw escapes:** `windowFromPlainTiff` has only `try/finally` (no `catch`) with `new lib.GeoTiffReader` at `raster.ts:327` outside the try, and `geo_transform()` (`:339`) / `read_band_f64(0)` (`:360`) inside the try; `open` calls `reader.geo_transform()` unwrapped (`:600`) after the constructor's try/catch and without freeing the reader if it throws; `writeCOG`'s `CogBuilder` creation and calls (`:726-738`) are inside `try/finally` with no catch. A raw string rejection reaches the script's `catch` as a string (not `CtxError`) and only becomes `INTERNAL` at the worker catch (`script-worker.ts:129`). `renderPng` throws plain `Error` for invalid dimensions (`map.ts:62-69`); `addLayer` validates bbox/size (`ctx.ts:118-130`) but width=height=0 with zero values passes validation and surfaces `INTERNAL` instead of `INVALID_INPUT`. |
| §9 mapping table (`ctx-api.md:511-513`) | range 200 → `RANGE_UNSUPPORTED` implemented (`range-source.ts:43-48`); TIFF parse → `DECODE` mostly; trap → `PLUGIN_TRAP` only at instantiation, guest trap maps `TOOL_FAILED` (`kernel.ts:237-242`); exit ≠ 0 → `TOOL_FAILED` + stdout hint/cause (`kernel.ts:250-256`) | `tests/raster-open.test.ts` (DECODE), `tests/kernel.test.ts:121,135`; `range-source` + `stac` + `openeo` network/range paths uncovered by code-literal grep | **Mapping gaps:** no producer test for `RANGE_UNSUPPORTED` / `NETWORK` / `NOT_FOUND`; a wasm guest trap in kernel produces `TOOL_FAILED`, not `PLUGIN_TRAP` (contract wording says "wasm trap → PLUGIN_TRAP"); 200 response on a non-range request? only the Range probe path implements it; "storage refusal → QUOTA" has no implementation site (localStorage failures are swallowed, e.g. `App.tsx:50-57`, `jobs.ts:21-23`) — likely not applicable to worker packages but §9 lists it. |
| §10.5 / §9: every wasm handle disposed at run end, cancelled or not (`ctx-api.md:518,526`) | `dispose` runs in `finally` in `script-worker.ts:146-150`; cleanups registered via `ctx.ts:205-213`; `writeCOG` frees builder in `finally` (`raster.ts:753-755`); `windowFrom*` free readers in `finally` | `tests/raster-open.test.ts:260-284` run-end disposal; code comments | **Gaps:** if a script is cancelled while awaiting an unresolved `layer`/`fit` ack, the promise never settles, so the run never reaches `finally` and handles leak until worker death; if the worker is terminated (plugin timeout/cancel/crash/OOM) `finally` never runs either (wasm memory freed only by process death — acceptable by design, but contract says "at run end" without noting worker-death). No test for disposal on cancel while awaiting ack, or on plugin timeout. |
| §7, worker-protocol §2: cooperative script cancel; pending unacked layer/fit requests reject `CANCELED`, acked layers stay (`worker-protocol.md:115,176`) | `script-worker.ts:198-200` sets `active.cancelled = true` only; pending `layerAcks`/`fitAcks` maps (`:107,110,202-215`) are never rejected; `ctx.checkCancel` fires only when the run reaches a checkpoint | `tests/protocol.test.ts:321-336` (cooperative loop), `tests/raster-open.test.ts:131-140` | **Gap:** cancel during an `await ctx.map.addLayer`/`fit` (or an unresolved fetch) hangs forever if the script does not poll; `layer` message was already sent by worker? For a layer sent before cancel: main `App.tsx:394-429` still registers it and sends `layerAdded`, so it may commit after cancel (not dropped as protocol §176 requires). No timeout/watchdog for script runs. |
| §7: plugins are not cancellable cooperatively; plugin budget enforced main-side; cancel escalates `worker.terminate()` | `client.ts:163-170` cancels by killing when `active.pluginRunning`; `handle` arms `setTimeout` on `pluginStarted` (`:133-144`), `kill` terminates + respawns + synthesises `CANCELED`/`PLUGIN_TRAP` error (`:111-131`); `PLUGIN_BUDGET_MS = 30_000` (`client.ts:16`) | `tests/client.test.ts:85-156` (watchdog kill/replace, init/plugins re-sent), `:158-179` (cancel escalation vs cooperative pre-`pluginStarted`) | **Bug/trap:** `handle` sets `active.watchdog = setTimeout(...)` on every `pluginStarted` **without clearing a previous watchdog** (`client.ts:134-144`); a run that calls two plugins leaves the first timer armed, which will later fire `kill` with the stale `msg.runId` — it is guarded by `active.runId !== runId` (`:117`), so it is a no-op if a later run is active, but if the second plugin triggers `kill` at 30 s then the first timer could fire against a newer run only if id matches (impossible) → mostly harmless but timer leak and misleading budget semantics ("30 s per `_start`" vs code doesn't clear). More important: no watchdog at all for non-plugin scripts (`client.ts:145-150` only disarms), so a hung script is uncancellable from the UI (no Cancel button exists, §5). |
| §10.6, worker-protocol §2: worker replaced after plugin trap, OOM, terminate (`ctx-api.md:527`; `worker-protocol.md:126`) | `client.ts` `spawn` adds `message` + `error` listeners (`:88-103`); `error` calls `events.onWorkerError` and if `active !== null` `kill(..., "PLUGIN_TRAP", "worker crashed")` (`:97-100`); `kill` terminates, calls `spawn()`, emits error (`:111-131`) | `tests/client.test.ts:85-156` covers budget kill + respawn + plugin re-upload; no test for `worker.onerror` / crash, OOM, or idle death | **Gaps:** (a) **OOM is undetectable/indistinguishable** from a trap reply — if wasm traps on memory allocation it returns `PluginResult.trap`, no worker replacement, so §10.6's OOM trigger has no implementation. (b) **Idle worker death:** `spawn`'s error handler emits `onWorkerError` (`App.tsx:268-274` sets phase "died") but only `kill`s when `active !== null` (`client.ts:99`); when idle no new worker is spawned, yet the next `run()` posts to the dead `current` worker (`:157-161`) and the UI stays `running=true` forever (no cancel button). `WorkerStatus` promises "a fresh worker will spawn on the next run" (`WorkerStatus.tsx:51`) but the client does **not** do this. (c) `WorkerLike` has no `messageerror` handling (`client.ts:20-25`). (d) `run()` overwrites `active` without refusing when a run is already active (`:157-161`); the worker rejects the second run synchronously with `INTERNAL`, but the client has already replaced the `active` record, orphaning the first run's watchdog/cancel target. (e) Respawn handshake is fire-and-forget: `spawn()` immediately `handshake()`s (`:101`), no wait for `ready`, and `ready` messages are forwarded but ignored by the client (`:145-151`); if a run is started before the new worker finishes wasm boot, the message queues in the new worker (likely fine) but state/phase claims "ready" early (`App.tsx:477`). (f) `kill` sets `current = spawn()` before emitting the terminal error, and `spawn`'s handshake can immediately start plugin copying; no test asserts ordering. |
| §9/§10 Run & Job state when worker dies; partial results | App: `result` sets `ok` and logs; `error` resolves agent run, sets `lastRun error`, `runError`, clears `running` (`App.tsx:445-481`); `onWorkerError` sets `lastRun error`, phase `died`, `runError` (`:268-274`); logs/layers/items live on main thread and survive (`App.tsx` state) | No tests for state survival after worker death, plugin timeout, OOM; `tests/plugins`/specs don't cover recovery | **Gaps/decisions:** (a) Terminal message has no partial-success concept; `result` requires full completion, errors discard `stdout`/duration until finally? `error` carries only message/hint/cause; agent `RunOutcome` is `cancelled` only for `CANCELED`, else `error` (`App.tsx:463-473`). (b) On error, `lastRun` is set to `error` for **both** `CANCELED` and failures (`App.tsx:475`), so RunBar shows "Failed after Xs" for a cancelled run even though `runStatusText` supports `cancelled` (`run-status.ts:35-36`); the only way a `cancelled` status is produced is the agent path (`App.tsx:463-465`), never the human run bar. (c) `onWorkerError` fires for any worker error even with no active run; active run then also receives synthesized `kill` error message — UI ends phase `ready` (from `error` handler `App.tsx:477`) overwriting the `died` phase (`:273`), and `runError` is overwritten by the synthesized message containing the "worker was replaced" hint. If idle death, phase stays `died`, client doesn't respawn (see table above), and pressing Run hangs. (d) OpenEO `JobHandle` lives only in the worker (`ctx.openeo` session, `openeo.ts`); worker death drops all handles, but submitted job ids persist in `localStorage` via `jobs.ts` (`jobs.ts:1-29`; `openeo.ts:247-250` logs `openeo-job`; `App.tsx:757-760` JobPanel) and can be re-attached after re-pasting a token (`jobs.ts:14-19`). In-flight job submissions whose response was lost cannot be recovered; no automatic poll. No test covers worker death with a stored job. (e) Layers committed before death stay; partial script output that had not reached `ctx.map` is lost; no test. |
| §7/§10 UI error text/retry paths | RunBar renders `runError` as `<p role="alert" data-testid="run-error">{runError}</p>` with `message — hint` only (`RunBar.tsx:82-86`, `App.tsx:469-480`); `code` and `cause` never shown (cause stringified in payload `script-worker.ts:134-143` but unused by App); retry = press Run again (`RunBar.tsx:38-46`); runScript clears error/lastRun at start (`App.tsx:492-493`); no Cancel control anywhere in RunBar (`RunBar.tsx` has only Run, openEO sample, Copy, Clear) | Playwright specs assert `run-error` count 0 on happy paths; `tests/plugin.spec.ts:22-53` trap result; `tests/agent.spec.ts:123-150` broken script error toast; no spec asserts `run-error` text/hint/code formatting, cancellation UI, retry, or worker death | **Gaps:** no human-triggered cancel UI at all (only `AgentBridge.cancel()` calls `client.cancel` — `App.tsx:322,325-327`); retry is implicit re-run, but after an idle worker death re-run hangs; `runError` shows no code/cause and is not persisted; RunBar status "Failed after" vs error alert for cancel is inconsistent; no retry button or "restore" path for lost worker state; error text includes raw upstream messages (hint) with no localisation/truncation policy. |
| Automated coverage overall | Unit suites: `tests/protocol.test.ts`, `tests/client.test.ts`, `tests/ctx-errors.test.ts`, `tests/kernel.test.ts`, `tests/raster-*.test.ts`, `tests/openeo.test.ts`, `tests/plugin.test.ts`, `tests/ctx-types.test.ts`; Playwright: happy-path specs, plugin trap, agent error, login, etc. | Code-literal grep over `tests/`: `NOT_FOUND`, `RANGE_UNSUPPORTED`, `NETWORK` have no behavioral producer/consumer tests (`tests/cog-layer.spec.ts:46` only mentions `NOT_FOUND` in a comment); no tests for `WorkerStatus` (`grep WorkerStatus tests` empty), `cancel(` in `tests/*.spec.ts` empty, no `worker-phase` assertions; no tests for worker crash/`onerror`, OOM, idle death, pending-ack cancel, handle disposal on cancel, partial results, renderPng error, raw wasm throws | **Gap:** the failure paths that #71 needs a bar for are mostly untested; what exists is unit coverage of a handful of codes and the plugin watchdog/cancel escalation. |

## 4. Cancellation: Scripts vs Plugins (detail)

- **Script cooperative path:** `ctx.checkCancel()` (`ctx.ts:66-73`) aborts `ctx.signal` and throws
  `CANCELED` with hint "committed layers stay on the map (ctx-api §7)". `script-worker.ts:198-200` only
  flips `active.cancelled`. Nothing interrupts a script blocked on `await` (e.g. `ctx.map.addLayer`
  awaiting `layerAdded`, `ctx.map.fit` awaiting `fitDone`, `ctx.openeo.status/logs/result`, `stac.search`
  fetch, `raster` fetch). Contract worker-protocol `:176` requires pending unacked `layer` requests to
  reject `CANCELED`; not implemented: `layerAcks`/`fitAcks` maps are only resolved on main-thread acks
  (`script-worker.ts:201-216`), never rejected. Main-side `App.tsx` handles `layer` unconditionally
  (`:394-429`) and registers it even after a cancel was requested; `layerAdded` is sent before checking
  run status. So a layer sent just before cancel can both commit and leave the script awaiting nothing
  (it may already have resolved), while one pending at cancel can hang. No script watchdog exists in
  `client.ts` (only plugin timer, `:134-144`), so a non-cooperative script cannot be killed via `cancel`.
- **Plugin path:** `client.ts:163-170` kills the worker immediately when `active.pluginRunning`, emitting
  `CANCELED` with hint "the worker was replaced; the wasm kernel reloads on the next run" (`:122-130`)
  after `kill`; budget expiry emits `PLUGIN_TRAP` message `plugin "<tool>" exceeded its N s budget`
  (`:137-143`). The includes `worker.terminate()` and a fresh worker, matching the protocol's death
  path except message/hint text differs from the doc example (`"worker terminated"` / `"wasm kernel
  reloading"`). `plugin.ts` never gets a chance to report `trap: "terminated"`. `active.pluginRunning`
  is never reset if the plugin returns (the run ends and `active=null` on terminal message, fine).
  The `pluginStarted` handler does not clear an earlier watchdog (see table).

## 5. Worker replacement paths — what actually exists

| Trigger | Detection in `client.ts` | Respawn + state restore | Gap |
|---|---|---|---|
| Plugin over 30 s budget | timer on `pluginStarted` (`:134-144`) | `kill`: terminate, `spawn()`, handshake replays plugins+init+backendUrl (`:79-86,121`), synthesised `PLUGIN_TRAP` | no watchdog clearing on repeat `pluginStarted`; no OOM; no test of restart with real kernel (unit fake only) |
| Explicit cancel during plugin | `cancel()` sees `pluginRunning` (`:164-166`) | same `kill` with `CANCELED` | UI has no cancel; contract's `code:-1, trap:"terminated"` unreachable |
| Worker `error` event (crash) | `addEventListener("error")` (`:97-100`) calls `onWorkerError` and kills if active | respawn only if `active !== null`; idle crash no respawn | no `messageerror`; idle death leaves dead worker; no test |
| OOM | none | none | not detected; may appear as plugin trap result (no restart) or worker error depending on wasm behaviour — unknown |
| Second run while active | worker rejects `INTERNAL` (`script-worker.ts:177-186`) | client overwrites `active` (`:157-161`) | client doesn't guard `active`; first run's watchdog lost; UI, however, disables Run while `running` (`RunBar.tsx:42`) and `runScript` refuses if `runningRef.current` (`App.tsx:491`), so only agent/explorer/programmatic races can reach it |
| Worker idle death | error event → `onWorkerError`, no kill | no respawn despite WorkerStatus copy (`WorkerStatus.tsx:51`) | next Run hangs; no recovery test |

## 6. Partial results, handle disposal, Run/Job state

- **Partial results:** only committed `ctx.map` layers survive cancellation/death (main-side layer store,
  `App.tsx:394-429`). A cancelled script's `result` is not emitted; an `error` payload carries no partial
  item/stdout (`protocol.ts:81-86`, `script-worker.ts:129-145`). On success `checkCancel()` runs before
  `finish` (`script-worker.ts:120`), so a cancel arriving simultaneously turns a finished script into
  `CANCELED`, discarding the result while layers stay (matches §7, worth knowing). Kernel tool output
  before a later failure is only in `hint` for non-zero exit (`kernel.ts:250-256`); tools that wrote
  files but then failed do not return files (`plugin.ts` does return files on plugin trap, §349).
- **Handle disposal:** `dispose()` in `finally` (`script-worker.ts:146-150`; `ctx.ts:205-213`) frees raster
  handles/budgets; tested in `tests/raster-open.test.ts:260-284`. No test for disposal after cancel,
  cancellation while awaiting ack (run never ends), or worker kill.
- **Run/Job state:** logs (capped ~200 lines in App), layers, STAC items live main-side and survive a
  worker kill. OpenEO in-memory session + `JobHandle`s die with the worker; stored job ids survive via
  `localStorage` (`jobs.ts:26-36`, ADR-0015) and can be re-attached after token re-paste, not recovered
  automatically. `run-status.ts` vocabulary has `ok | error | cancelled` (`:5`) but App never records the
  `cancelled` status for human runs (`App.tsx:475`). `AgentBridge` maps `CANCELED` to `cancelled`
  (`:463-465`), everything else to `error`.

## 7. UI error text and retry paths

- Error string is `message — hint` or `message` (`App.tsx:469-480`); rendered only in RunBar's
  `data-testid="run-error" role="alert"` (`RunBar.tsx:82-86`). No code shown, cause dropped, no link to
  docs, no distinction between worker death and script error beyond text.
- `onWorkerError` writes `error.message` (e.g. "worker crashed") then `kill` writes the synthesized
  message with "the worker was replaced…" hint; both can fire, last writer wins (`App.tsx:268-274` vs
  `:462-481`), and phase flips `died` → `ready` even though the new worker has not emitted `ready`.
- Retry = click "Run script" again (`RunBar.tsx:38-46`), which clears `runError`/`lastRun`
  (`App.tsx:492-493`) and resends the current editor code; there is no one-click retry, no error
  persistence across reload, no cancel. Run button disabled while `running` (`RunBar.tsx:42`), so a hung
  run permanently disables the only escape unless the page is reloaded. `run-status` string for cancel
  exists (`run-status.ts:35-36`) but is unreachable for human runs because `lastRun.status` is set to
  `error` unconditionally (`App.tsx:475`).
- WorkerStatus shows `phase` text and `WorkerStatus.tsx:51` promises respawn on next run; not true for
  idle deaths. No Playwright assertion anywhere on `worker-phase` / `WorkerStatus`.

## 8. Automated coverage inventory (what exists / what's missing)

Existing unit coverage relevant to this audit:
- `tests/client.test.ts`: handshake/init/plugin upload (`:64-95`), plugin watchdog kill/replace and
  plugin+init replay at new worker (`:96-151`), terminate cancels watchdog (`:152-156`), cooperative
  cancel vs plugin escalation (`:157-179`). Fake worker only (no wasm/browser Worker).
- `tests/protocol.test.ts`: second-run `INTERNAL` (`:302-336`), cooperative cancel (`:321-336`), script
  Error → `INTERNAL` (`:356-366`), sandbox blocks fetch (`:368-377`), openEOConnect result (`:379-389`),
  run-after-terminal (`:391-402`).
- `tests/ctx-errors.test.ts:5-36`: `toCtxError` 4 cases.
- `tests/kernel.test.ts`: `UNSUPPORTED` (`:67`), `TOOL_FAILED` (`:121,135`), `EMPTY_RESULT` (`:146`),
  checkCancel pre/post tool (`:156`), real-kernel smoke with 30 s timeout (`:252,263`).
- `tests/raster-open.test.ts`: `CANCELED` before ensureLib (`:131-140`), `DECODE`, `QUOTA`, run-end
  disposal (`:260-284`). `tests/raster-writecog.test.ts`: `CANCELED` before encode, `QUOTA`.
- `tests/plugin.test.ts`: `pluginStarted` first (`:137-149`), invalid name/tool (`:151-167`), trap result
  `code -1` (`:186-194`), instantiation `PLUGIN_TRAP` (`:196-213`), `CANCELED` pre-check (`:215-235`).
- `tests/openeo.test.ts`: expired/401 `OPONEO_AUTH`, `result` before finished, stored jobs.

Playwright: happy paths (`explorer`, `openeo-chain`, `star-chain`, `map-fit`, `aoi`, `basemaps`,
`header`, `resize`, `responsive`, `references`, `login`, `raster-open`, `cog-layer`, `smoke`; note
`tests/raster-network.test.ts` is a Node integration suite skipped unless `RUN_NETWORK_TESTS=1`, not
Playwright) plus `tests/plugin.spec.ts:22-53` (uploaded plugin trap result) and
`tests/agent.spec.ts:123-150` (broken script error outcome). No spec exercises cancel, plugin timeout/watchdog kill, worker crash,
OOM, idle death, worker recovery, partial results, disposal, `WorkerStatus` phase, or `run-error` text
shape. Search of `tests/*.spec.ts` for `cancel(` / `worker-phase` / `timeout` recovery returns nothing.

Missing across both layers:
1. Per-code matrix tests: all 13 codes, producers in `src/worker/runner/*`, envelope serialization and
   UI rendering; specifically `NOT_FOUND`, `RANGE_UNSUPPORTED`, `NETWORK` have no producer test.
2. Raw-string boundary tests for unwrapped wasm calls (`raster.ts:327,339,360,600,726-738`) and
   `renderPng` Error path.
3. Cancellation during unresolved awaits: pending `layerAdded`/`fitDone` rejection (`worker-protocol:176`),
   cancel during openEO request, cancel during `stac.search` JSON parsing, script that never calls
   `checkCancel`.
4. Worker crash via `onerror` (active and idle), idle respawn on next run, repeated `pluginStarted`
   watchdog, OOM behaviour/classification, respawn ordering (`ready` before next run), worker `error`
   after `terminate`.
5. State survival: layers/logs/items/jobs after worker death; Run status `cancelled` vs `error`; UI
   `run-error` text/hint/code and retry path; WorkerStatus phase transitions.
6. Real-browser e2e of plugin timeout kill (30 s budget shortened somehow) and recovery.

## 9. Existing issues and flakes (as observed)

`gh issue list --state all` and `git log` at `f0861fd`:
- No open issue about error/recovery behavior. #71 ("Define the v1 error, recovery and test bar") is the
  dependency, blocked by this ticket and #68; #60 is the map issue explicitly not to touch. Roadmap
  #60–#84 open (not read except #71 title; out of scope).
- Closed flakes (historical, likely fixed): #24 `kernel.test.ts` timeout (5 s budget; fixed in
  `06a68cf` "test: make agent and kernel tests fast…"), #26 `login.spec` background request count,
  #35 `agent.spec` 30 s timeout under load. No currently open flake label or flaky-test issue found.
- `playwright.config.ts` CI has `retries: 1`, which can mask a one-shot failure in CI; local `retries` is
  default 0. Worth deciding in #71 whether error/recovery e2e may rely on retries (a flaky recovery path
  would be a contract failure, not a flake).
- No known open bug tickets for the client idle-death, pending-ack cancel, watchdog timer, or UI cancel
  gaps above; those appear unrecorded before this audit.

## 10. Decisions #71 must make (not resolved here)

1. **Contract truth for plugin cancel:** adopt implementation (`CANCELED` run error, worker replaced) and
   amend §7's `code: -1, trap: "terminated"` wording, or require the runtime to surface a terminated
   `PluginResult`? Also reconcile §10 rule 6 "worker replaced after plugin trap" with §5/protocol "trap
   is returned, no restart".
2. **Human cancel surface:** is a Cancel control in the RunBar a v1 requirement (and for which
   initiators: human, explorer, agent)? Today cancel is reachable only through the agent bridge; decide
   whether to fix the dead-end or explicitly document it as out of v1.
3. **Cooperative-cancel completion rule:** must pending `layer`/`fit` acks reject `CANCELED` per
   worker-protocol `:176`, and must a script blocked on an await be cancellable without polling? Decide
   whether to require cancelling pending awaits + disposal, or accept "cancel takes effect at next
   checkpoint" and forbid/handle hangs.
4. **Script watchdog / hard timeout:** keep only the 30 s plugin budget, or add a run wall-clock/abort
   policy for non-plugin work (and openEO long jobs, e.g. 164 s example in `jobs.ts:4`)? Does cancel
   abort in-flight network (`ctx.signal` into openEO fetch)?
5. **Worker replacement contract:** define triggers (plugin budget, worker crash, explicit cancel,
   OOM) and behaviour for idle death (respawn on next run vs on error); is OOM detection required in v1
   (and how, given wasm has no declared max) or explicitly deferred? Must a run wait for `ready` after
   respawn?
6. **Run state model:** should every terminal path set `ok | error | cancelled` consistently (`lastRun`
   currently error for cancel); should terminal worker errors carry partial layers/logs/items; what is
   preserved vs discarded on death; should a killed run's error code/hint text be standardised
   (`PLUGIN_TRAP`/`CANCELED`, exact message/hint strings)?
7. **Error surface:** what must the UI show (code? message? hint? cause?), where (RunBar alert, console
   rail, WorkerStatus), retry affordance (one-click retry vs rerun), and error persistence/restore.
8. **Job recovery:** is re-attach of stored openEO job ids after worker death/reload part of v1
   recovery (and what happens to an in-flight submit whose response was lost)? Is any automatic
   reconnection allowed, or only manual re-attach with re-paste as `jobs.ts:14-19` promises?
9. **Error taxonomy bar:** which codes/producers are mandatory for v1, and must mapping follow §9
   literally (guest wasm trap → `TOOL_FAILED` vs section's `PLUGIN_TRAP`; storage refusal → `QUOTA`)?
   Must every package call wrap raw wasm throws (fix `raster.ts` unwrapped paths) and populate `cause`?
10. **Test bar:** which unit tests are mandatory (per-code producer/envelope, `toCtxError` matrix
    including raw strings, all swap/death paths) and which Playwright scenarios must exist (human cancel,
    plugin timeout + recovery, worker crash/idle death, partial layers, run-error text, retry)? Which
    existing/flaky specs are gates vs advisory, and what timeout/retry policy applies?
11. **Duplicate/stale terminal messages and `runId` correlation:** enforce main-thread run id checks
    (`App.tsx` ignores `msg.runId` in `handleMessage`) and client `run()` active guard?
12. **Accessibility/UX of errors** (announced alert, status live region): #71 note says accessibility is
    not a selected gate — confirm whether that stays true for newly required error/cancel surfaces.

## 11. Open questions / unknowns to verify before setting the bar

- Real-browser behavior when `worker.onerror` fires while WASI wasm OOMs: does it fire `error`, does
  the message reach `client.ts` guard, and what message text? No test/probe in repo; needs a manual or
  automated probe (Node/workerd vs browser differences).
- Does `new Worker(... type:"module")` queue `run` messages sent before the worker's `ready`? Client
  currently doesn't wait; likely postMessage queueing works, but the protocol's restart handshake is not
  explicitly gated on `ready` (`worker-protocol.md:126` only says re-sends init/plugins).
- Whether an in-flight `ctx.map.addLayer` after `cancel` has already posted the `layer` message and
  whether the main thread's ack then resolves a promise that later `checkCancel`s — order-dependent;
  code shows no cancel guard on `layer` handling in `App.tsx:394-429`.
- Whether `toCtxError` `cause` always populated requirement (§9) is intended for every `CtxError`
  helper (currently helpers omit it) or only wrapped unknown errors.
- Whether `NOT_FOUND` / `RANGE_UNSUPPORTED` / `NETWORK` absence of tests reflects low risk (only
  reachable with remote fixtures) or an oversight; the repo has `range-source` probe constants (`256
  KiB` probe, 8 MiB cap) and no unit test file exercising a 200-to-Range response.

## Sources

- `docs/ctx-api.md` §5 (`:331-351`), §7 (`:448-465`), §9 (`:472-518`), §10 (`:520-531`).
- `docs/worker-protocol.md` §2 (`:60-139`), "Worker death" (`:126`), §3 (`:142-185`, line `:176`).
- `src/worker/protocol.ts:66-86,107,139`; `src/worker/client.ts:16,20-25,70-190`;
  `src/worker/script-worker.ts:96-216`; `src/worker/runner/errors.ts:1-45`; `ctx.ts:41-213`;
  `map.ts:62-69`; `plugin-api.ts:45-122`; `plugin.ts:88-138`; `kernel.ts:67-351`;
  `openeo.ts:45-264`; `stac.ts:24-199`; `range-source.ts:10-61`; `raster.ts:231-756`.
- `src/App.tsx:149-163,255-285,294-337,394-536,730-768`; `src/shell/RunBar.tsx:21-89`;
  `src/shell/WorkerStatus.tsx:8-68`; `src/shell/run-status.ts:5-42`; `src/jobs.ts:1-36`.
- Tests cited inline: `tests/client.test.ts`, `tests/protocol.test.ts`, `tests/ctx-errors.test.ts`,
  `tests/kernel.test.ts`, `tests/raster-open.test.ts`, `tests/raster-writecog.test.ts`,
  `tests/plugin.test.ts`, `tests/openeo.test.ts`, `tests/plugin.spec.ts`, `tests/agent.spec.ts`.
- `git log --oneline -150` at `f0861fd`; `gh issue list --state all --limit 60` executed 2026-12-24;
  issue #65 body; #71 title; `playwright.config.ts`.
