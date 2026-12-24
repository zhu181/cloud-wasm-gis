# Security and trust boundaries — current state (answers #66)

Scope: what security and trust boundaries exist **today** at `origin/main` `f0861fd`, what the
repo actually enforces in code/configuration, and where the gap is. This note does **not** set the
v1 boundary; that is #72 (linked from the ticket). Terms follow `GLOSSARY.md` (Script, Plugin,
Agent tool, Thin backend, Artifact, Signed asset URL).

Method: read the ADRs and the code they cite (`src/worker/runner/sandbox.ts`, `plugin.ts`,
`src/worker/runner/openeo.ts`, `src/token.ts`, `src/jobs.ts`, `src/agent/*`, `server/*.ts`,
`wrangler*.toml`, `vite.config.ts`, `index.html`, `package.json`, `scripts/vendor-wasm.mjs`,
`.github/workflows/deploy.yml`, `.github/dependabot.yml`). No live probes were run for this
ticket; deployment facts come from ADR-0018 and `docs/thin-backend.md` (which record the
2026-12-12 cutover and its smoke checks). External platform behaviour is cited to vendor docs and
is marked "docs, not probed here".

## 1. What runs where and who is trusted

| Piece | Where it runs | Trusted? | Enforced by |
|---|---|---|---|
| User Script (editor or `run_script`) | The one page Web Worker, `new Function("ctx", code)` | **Yes — trusted code** | Shadowed globals only; explicitly not a security boundary (ADR-0006; `docs/ctx-api.md` §8) |
| WASI Plugin (`.wasm` added in Plugins panel) | Same Worker, `@bjorn3/browser_wasi_shim`, `/work` preopen | **Yes — trusted code** | No host-function capability model (ADR-0003); 30 s main-thread watchdog kills the Worker (`docs/ctx-api.md` §5); no signature/hash check |
| geolibre-wasm tools (`ctx.run`) | Same Worker, ~24 MiB WASM kernel | Yes (pinned npm package) | `package.json` pin `geolibre-wasm@1.9.0`, copied from `node_modules` by `scripts/vendor-wasm.mjs` |
| Main thread / shell (React, Monaco, MapLibre, deck.gl) | Browser page | Yes | No CSP; third-party origin is not isolated (see §3, §4) |
| Agent (`run_script`, `get_ctx_api`, `get_artifact`) | Caller is an external agent; execution is the page Worker | Caller is treated as the user | ADR-0017; `src/agent/tools.ts`; caps only, no confirmation/auth |
| Optional thin backend (`/api/*`) | Cloudflare Worker behind service binding, same public origin | Trusted deployment, but exposed to anyone | `server/static.ts`, `server/backend.ts`; suffix allowlist, CORS echo, rate limit |
| Device-flow broker | Same backend Worker, stateless | No stored credentials | `server/backend.ts:138-215`; `docs/thin-backend.md` §2 |
| CDSE openEO API / identity, Earth Search, basemap hosts | Remote third parties | No | Browser fetch; environment-dependent CORS |

## 2. Inventory table

Status column distinguishes **documented trusted-code model** (the repo states the limit and
does not claim otherwise) from **gap / candidate v1 blocker** (something a reasonable reader would
assume is protected, or a missing hardening layer the repo itself flags). "Decision for #72" means
this note supplies evidence only.

| # | Boundary | Promise / disclosure in repo | Actual enforcement (evidence) | Gap / risk | Status |
|---|---|---|---|---|---|
| 1 | Script execution (`new Function`) | "Ergonomics boundary, not a security boundary" (`GLOSSARY.md` "Script scope"; ADR-0006; `docs/ctx-api.md` §8) | `compileScript` shadows `fetch`, `XMLHttpRequest`, `WebSocket`, `Worker`, `importScripts`, `eval` with throwing stubs, then `new Function("ctx", stubs + code)` (`src/worker/runner/sandbox.ts:12-30`). Sloppy mode is deliberate so the `eval` `const` parses (`sandbox.ts:7-8`) | `Function` constructor escape (`(()=>{}).constructor`) reaches the real Worker globals; a Script can still fetch any origin, read worker globals, and persist globals across Runs in the resident Worker | Documented trusted-code model |
| 2 | WASI Plugin | "No host-function capability model, so a plugin is trusted code" (ADR-0003:7); plugin inputs/outputs documented (`docs/ctx-api.md` §5) | `runPlugin` instantiates with only `wasi_snapshot_preview1` imports, fresh `/work` VFS, inputs `readonly`, flat-name check (`src/worker/runner/plugin.ts:50-60, 88-138`). Plugin bytes come only from user's `.wasm` file picker (`src/shell/PluginPanel.tsx:17-33`); `ctx.plugin.run` accepts bytes or a session name (`src/worker/runner/plugin-api.ts:45-76`) | No signature/integrity check on added wasm; no memory cap ("Plugin output is not memory-budgeted", `docs/ctx-api.md` §5); `_start` is synchronous and uncancellable — only a 30 s watchdog that terminates the whole Worker (`docs/ctx-api.md` §5; `src/worker/client.ts:16, 120, 136-140`). Plugin cannot call network via WASI imports (shim has no sockets) but can burn CPU/memory and read any inputs handed to it | Documented trusted-code model; memory/CPU bound is a gap candidate |
| 3 | Single long-lived Worker | "All script execution happens in a single resident worker"; scripts run serially; long runs cancelled cooperatively (ADR-0004:3) | `src/worker/client.ts`; `src/worker/script-worker.ts:145-175`; cancellation is cooperative (`ctx.checkCancel()`), plugin watchdog calls `worker.terminate()` and respawns | Worker state (`accessToken`, `backendUrl`, plugin map, module globals) survives across Runs; a cancelled script that never yields blocks the queue until terminated; one script's `globalThis` pollution/state is visible to the next Run | Documented trusted-code model |
| 4 | Pasted openEO token (always-available login) | "Lives in memory only — never `localStorage`, never a URL, never a repo file, never a build artifact" (ADR-0010:26); token is "never exposed to a script" (`docs/ctx-api.md` §6) | `tokenRef = useRef<string \| null>(null)` (`src/App.tsx:178`); pasted value normalized and expiry-checked (`src/token.ts:5-35`, `src/shell/LoginPanel.tsx:64-78`); only non-token state persisted: job ids/titles (`src/jobs.ts:14-29`) and basemap choice (`src/App.tsx:51`). Token travels main→worker on `init` / `openEOConnect` messages (`src/worker/client.ts:47-49, 177-180`; `src/worker/script-worker.ts:157, 164`; `docs/ctx-api.md` §6 lines 407-413). Worker sends it as `Authorization: Bearer oidc/CDSE/<token>` (`src/worker/runner/openeo.ts:22-25, 101-107`) | The token is in Worker module scope, not on `ctx`; a Script with `Function` escape can still invoke `ctx.openeo` operations using it (by design: `connect()` without argument uses the pasted token, `openeo.ts:184-197`) and can use escaped `fetch`. No CSP or XSS containment protects the page's in-memory token from a compromised dependency/third-party script (§3, §6). `jwtExp` decodes the token payload without verifying (`src/token.ts:10-28`) — used only as a UX check, documented | Documented trusted-code model; absence of CSP is the amplifying gap (#9 below) |
| 5 | Device-flow broker (`/api/device/start`, `/api/device/token`) | Stateless, holds no credential, no KV/session; only the public default client id (`docs/thin-backend.md` §2; `server/backend.ts:10-12`) | Generates PKCE S256 verifier/challenge with `crypto.getRandomValues`/`crypto.subtle` (`server/backend.ts:78-86, 138-183`); relays `/token` status and body as-is without inspecting/storing (`server/backend.ts:185-215`); `client_id` is the openEO default public client (`server/backend.ts:22`) | Endpoints are callable by any non-browser client on the public origin; CORS only limits browser reads (`server/backend.ts:54-66`). The access token transits the broker response; the Worker is trusted infrastructure, not a secret store. `password` grant deliberately not built (`docs/thin-backend.md:92-98`) | Documented; no stored-secret risk |
| 6 | Byte proxy (`GET /api/fetch?url=`) | Authorless byte pipe; presigned URLs self-authorizing; allowlist checked before DNS; 1 GiB declared-size cap; Range/206 passthrough (`docs/thin-backend.md` §1) | Host must end with `.dataspace.copernicus.eu` before `fetch` (`server/backend.ts:30, 68-70, 88-104`); only `Range` forwarded (`backend.ts:106-110`); refuses declared `Content-Length` > 1 GiB (`backend.ts:37-39, 111-114`); streams body (`backend.ts:135`); CORS echoes only site + localhost (`backend.ts:34-35, 54-66`) | (a) `fetch` default redirect mode follows redirects; only the **initial** hostname is allowlisted — an allowlisted host answering 302 to another host would be followed (Cloudflare `fetch` docs: redirect default `follow`, not probed here). (b) Size cap checks only a declared `Content-Length`; chunked/no-length responses are not bounded by the handler (`backend.ts:111-114`; `docs/thin-backend.md:65-68` notes no time cap locally, platform wall-clock is de-facto). (c) Policy says keep `openeo.dataspace.copernicus.eu` out, but the implemented single suffix rule still allows it (`docs/thin-backend.md:47-54, 281-284`). (d) No caller auth — open relay bounded only by rate limit (#7) | Gaps (a)–(c) are concrete hardening candidates; (d) is a documented prototype trade-off |
| 7 | Rate limiting / abuse of public `/api/*` | Advertised as "600 requests per 60 seconds per client IP", per location/approximate, not a global quota; fail-open (`wrangler.assets.toml` `[[ratelimits]]`; ADR-0018:40-48; `docs/thin-backend.md:275-279`) | `checkRateLimit` in `server/static.ts:29, 42-66`: exempts non-`/api/*`, `OPTIONS`, `/api/health`; key is `CF-Connecting-IP` or `"unknown"`; binding absent locally/tests returns `null`; limiter error fails open; `429` + `Retry-After: 60` | Per-location counters can be evaded by spreading requests; `"unknown"` bucket if header missing; fail-open is deliberate; `/api/health` and preflights unthrottled; dev middleware in `vite.config.ts:35-95` has **no** rate limiter or size cap (dev only) | Documented prototype trade-off; global counter would need a Durable Object |
| 8 | Same-origin deployment (page + `/api/*`) | One public origin `https://gis.zhu12345.us.ci/`; backend has no public hostname; both Workers `workers_dev=false`, previews disabled (ADR-0018; `wrangler.assets.toml`; `wrangler.toml`) | `server/static.ts:68-84` forwards `/api/*` to `env.BACKEND.fetch(request)` and everything else to `env.ASSETS.fetch(request)`; config is `{"backendUrl":""}` so discovery probes `/api/health` relative to page (`src/backend-config.ts:34-61`; `docs/thin-backend.md:257-266`); backend CORS allowlist is the one origin + localhost (`server/backend.ts:34-35`) | Good boundary hygiene, but the backend Worker is still reached by anyone through the site Worker; no admin/diagnostic surface remains. `config.json` is runtime-fetched and fail-safe to no-backend (`backend-config.ts:7-11, 58-60`) | Documented and tested; no gap found |
| 9 | Response headers / CSP / COOP-COEP | ADR-0018:58-59 explicitly: "**does not add COOP/COEP/CSP**"; `crossOriginIsolated` remains false; `docs/thin-backend.md:286` lists CSP as "hosting-day tightening (noted, not scheduled)" | `server/static.ts` returns only `Content-Type`/`Cache-Control` JSON or `env.ASSETS.fetch`; `index.html` has no CSP meta and no inline third-party script; no `_headers` file in repo; grep found no `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP or COEP anywhere in `server/` or `wrangler*.toml` | No CSP, so any injected/compromised script or dependency can read the in-memory token, call `fetch`, and drive every agent tool; no frame-ancestors / nosniff / referrer hardening; `crossOriginIsolated` unavailable (also blocks SharedArrayBuffer/Extism paths, ADR-0003:3,7) | **Gap candidate for v1** — repo explicitly flags it; decision #72 |
| 10 | Artifacts and signed-asset handling | Artifacts are "a layer's own bytes", main-thread owned, session-only, never persisted; export is browser download with sanitised `<name>-<runId8>.<ext>`; `get_artifact` caps at 4 MiB base64 (ADR-0019; `docs/ctx-api.md` §5) | Registry in `src/map/artifacts.ts:145-160`; name sanitisation `[a-z0-9._-]` + fallback `layer` (`artifacts.ts:66-77`); Blob + object URL + `download`, URL revoked after 1 s (`src/map/download.ts:10-22`); STAC Items/ItemCollection serialised as received (`artifacts.ts:95-111`); agent cap `src/agent/tools.ts:49-50, 209-219` | Artifact bytes and STAC JSON are handed to the user or agent unredacted; CDSE presigned asset hrefs inside exported Items are bearer-like until expiry (documented: presigned URLs self-authorize, `docs/thin-backend.md:28-35`); `local://<runId>/...` plugin asset hrefs are internal references. No disk persistence, so no at-rest secret store | Documented model; no blocking gap |
| 11 | WebMCP agent tools and relay | Page registers exactly three tools; "the page is the server"; agent tools run in the page and are the same Run as the Run button; `untrustedContentHint: true` on `run_script`/`get_artifact` (ADR-0017; ADR-0019 §5; `src/agent/README.md`) | `createAgentTools` in `src/agent/tools.ts:114-222`: `run_script` (≤200k chars), `get_ctx_api`, `get_artifact` (≤4 MiB); registered once with page lifetime abort (`src/agent/register.ts:27-60`), imported only when `document.modelContext` exists or secure-context polyfill loads; bridge wired to the same worker/run refs in `src/App.tsx:290-335` | **Any** agent/caller that the browser exposes `modelContext` to can run arbitrary trusted Scripts and read artifacts ≤4 MiB with **no user confirmation, per-origin permission, or capability scoping**; output is capped but that is a size bound, not an authorization bound. Relay (`@mcp-b/webmcp-local-relay`) is **not shipped**: README says loopback `127.0.0.1:9333`, `allowedOrigins` default `*`, name origin with `--widget-origin`, 60 s/request (`src/agent/README.md:18-25`); optional `relay-embed.html` loads `cdn.jsdelivr.net` script if a user copies it into a local `index.html` (`src/agent/relay-embed.html:1-14`) — a user-installed trust addition, not in the deployed bundle | Documented trusted-caller model; relay defaults are a user-facing runbook caveat; agent consent is an open question for #72 |
| 12 | Third-party network egress (what leaves the page) | No analytics/telemetry; page is static and talks to data APIs directly; optional same-origin `/api/*` (ADR-0011, ADR-0018) | Outbound hosts in source: Earth Search STAC `https://earth-search.aws.element84.com/v1` (`src/worker/runner/stac.ts:15, 148`), CDSE openEO `https://openeo.dataspace.copernicus.eu/openeo/1.2` (`src/worker/runner/openeo.ts:20`; collections `src/catalogue.ts:20`), CDSE identity/token (`server/backend.ts:18-21`), basemap tile hosts AMap default, ArcGIS, EOX, OSM (`src/map/basemaps.ts:28-53`), asset hosts from result hrefs, optional `/api/fetch` localhost/backend | Requests carry user-chosen bbox/date/collection queries (STAC search, openEO job), asset URLs (including presigned query strings), and the CDSE bearer token (only to `openeo.dataspace.copernicus.eu` and identity via broker). Default basemap AMap receives viewport tile coordinates and IP from every user; no privacy notice in-page; `Referer` behaviour unhardened (see #9) | Privacy disclosure gap for #72; no code-level exfiltration beyond documented third parties |
| 13 | Dependency supply chain / overrides | ADR-0016: transitive security fixes pinned with `overrides`; `npm run audit` reported 0 vulnerabilities on 2026-12-10; shipping dependencies gated in CI | `package.json` `dependencies` pinned; `overrides` `dompurify ^3.5.1`, `fflate ^0.8.4`, `image-size ^2.3.0`, `vite` alias (`package.json:64-70`); `image-size@2` is documented to break `texture-compressor` CLI, unused in browser path (ADR-0016:33-45); `npm run audit` uses explicit npmjs registry (`package.json` scripts); `.github/workflows/deploy.yml:31-33` runs `npm audit --audit-level=high --omit=dev` before build; Dependabot weekly with held-back GIS majors (`.github/dependabot.yml`); wasm binaries copied from `node_modules` with no separate hash check (`scripts/vendor-wasm.mjs`) | Overrides rot; audit only sees npm advisories, not bundled WASM provenance; dev dependencies excluded from the deploy audit (`--omit=dev`), though dev tools run in CI/deploy. `image-size` override is intentionally breaking an unused CLI, so any future Node use breaks loudly (documented) | Documented and CI-enforced; no v1 blocker found |
| 14 | Deploy pipeline trust | Deploy requires `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`; missing token is a hard failure; ADR-0018:66-69; `docs/thin-backend.md` §5 | `.github/workflows/deploy.yml:50-58` checks token non-empty then `wrangler deploy --config wrangler.assets.toml`; smoke `/api/health` and `/` (`deploy.yml:59-78`); backend is service-binding-only, separate `wrangler.toml`, optional Workers Builds path | Token scopes are Workers Scripts:Edit, Workers Routes:Edit, DNS:Edit (`docs/thin-backend.md:255-256`); a compromised repo/deploy token owns the origin and the in-memory token path. No branch protection or environment review is recorded in repo config | Documented operational trust; open question for #72 only if threat model includes repo compromise |

## 3. What the code does not claim (avoid over-claiming)

- **Script scope is not a sandbox.** `src/worker/runner/sandbox.ts:1-5` and `docs/ctx-api.md` §8 say
  so directly; `GLOSSARY.md` says "ergonomics boundary, not a security boundary". Do not describe
  shadowed globals as confinement.
- **Plugin hosting is not a capability system.** ADR-0003:7: "there is no host-function capability
  model, so a plugin is trusted code"; `crossOriginIsolated` is unavailable by design.
- **The thin backend is not a secret store.** ADR-0011:11-12; `server/backend.ts:10-12`;
  `docs/thin-backend.md` §2: the proxy holds no credential, the broker stores no state, the token is
  only relayed to page memory. The backend does not unlock browser OAuth on CDSE (ADR-0010:19,
  ADR-0011:5).
- **The page is not CSP-hardened.** ADR-0018:58-59 says no COOP/COEP/CSP is added; no security
  response headers are set today (`server/static.ts`; `index.html`).
- **The rate limit is not a global quota.** ADR-0018:46-48, 63-65; `docs/thin-backend.md:275-279`.
- **The relay is not part of the app.** `src/agent/README.md:18-27`: not shipped, loopback-only
  guidance, default `allowedOrigins` is `*` unless the user passes `--widget-origin`; its CDN
  script is only in `relay-embed.html`, a copy-paste snippet for a local `index.html`.

## 4. Concrete gaps (evidence, not a policy decision)

1. **No CSP / security headers on the single public origin** — `server/static.ts` adds none;
   `index.html` has none; ADR-0018 records the omission. This is the main amplifier for the
   in-memory token and the agent tools: any XSS or compromised bundle dependency gets the same
   capabilities as the user (read/use token via `ctx.openeo`, run scripts, call tools).
2. **Agent tools have no caller authorization or confirmation** — `src/agent/tools.ts:114-222`
   and `src/agent/register.ts:27-60`. Any agent the browser binds to `document.modelContext` can
   execute arbitrary Scripts (trusted-code level) and exfiltrate ≤4 MiB artifacts as tool results.
   The caps are output-size caps, not permission gates.
3. **Proxy allowlist checks only the initial hostname; size cap only declared `Content-Length`** —
   `server/backend.ts:101-114`. Redirect-following and chunked responses are the two unchecked
   paths; `docs/thin-backend.md` §6 also records that the suffix rule does not explicitly carve out
   the openEO API/identity hosts.
4. **Plugin limits are narrow** — task-level 30 s watchdog and worker termination
   (`docs/ctx-api.md` §5; `src/worker/client.ts:16, 120, 136-140`), no memory cap; a hostile or buggy `.wasm`
   can still freeze the resident Worker and disturb in-memory token/state for up to the watchdog
   window.
5. **Rate limiter is per-location and fails open** — `server/static.ts:42-66`; on a missing
   `CF-Connecting-IP` all such requests share the `"unknown"` key. Not a global abuse bound.
6. **Dev middleware has no rate limit, no size cap, no CORS restrictions** — `vite.config.ts:35-95`
   wraps the same backend for local dev only; it must never become the deployed handler.
7. **Third-party egress is implicit** — basemap tiles (AMap default) and catalogue APIs are
   contacted by the page/worker with user queries; no in-page disclosure. Signed asset URLs inside
   exported STAC JSON remain valid until expiry (documented bearer semantics).
8. **Build/deploy trust is the outer boundary** — a deploy token or compromised dependency can
   ship code on the origin that holds the token in memory; repository CI gates audit/build/smoke
   but nothing in the runtime isolates that.

## 5. Open questions for #72 (the security/trust ticket)

- Does v1 add a CSP (and which directives: `default-src 'self'`, worker/wasm, connect-src for
  Earth Search/CDSE/basemap hosts) and `nosniff`/`Referrer-Policy`/frame-ancestors, or explicitly
  document "trusted page, no CSP" as the accepted posture?
- Are agent tools allowed to run Scripts with the user's token without an in-page confirmation
  or origin scoping? If yes, state the trusted-caller model in README/UI; if no, define the gate.
- Is the Script `new Function` escape acceptable for v1 (documented ergonomics boundary), or does
  v1 require real isolation (separate origin/iframe/WASM interpreter)? ADR-0006 says the latter is
  a different architecture, not a patch.
- Does the proxy need redirect refusal (`redirect: "manual"`/`error`), a streaming byte counter,
  and an explicit API-host carve-out before v1, or are these accepted prototype gaps?
- Is the 4 MiB `get_artifact` base64 egress to an agent acceptable, and should exported STAC
  artifacts strip or warn about presigned asset hrefs?
- Is the per-location, fail-open rate limit enough for the public prototype, or does v1 require a
  Durable Object global counter / stricter endpoint throttling?

## 6. Verification notes / limits

- No live HTTP probes, CSP evaluations, or Cloudflare runtime tests were run for this ticket.
  Deployment state (single origin, service binding, `workers_dev=false`, Workers Static Assets) is
  from ADR-0018 and `docs/thin-backend.md` §5, both recording the 2026-12-12 cutover.
- Cloudflare `fetch` redirect default (`follow`) and Workers Rate Limiting granularity are cited
  from Cloudflare's Worker runtime documentation
  (https://developers.cloudflare.com/workers/runtime-apis/fetch/ and
  https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/); the repo itself
  only configures `fetch(parsed, { headers })` and the `[[ratelimits]]` binding
  (`server/backend.ts:110`, `wrangler.assets.toml`).
- W3C WebMCP is a Community Group Draft (ADR-0017:75-79); browser support and exposure semantics
  may change, so the agent-tool trust question is version-sensitive.
- `src/agent/README.md:29-31` and `tests/mcp.spec.ts` exercise the relay path in CI with the
  installed package; the repo does not vendor the relay (`package.json` devDependency only).
