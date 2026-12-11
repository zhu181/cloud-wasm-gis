# Optional thin backend — authorless byte proxy + device-flow broker

Status: **implemented locally, not hosted** (resolves #16, follows ADR-0011).
`server/backend.ts` (the Workers-shaped handler) plus the dev-only Vite
middleware in `vite.config.ts` serve `/api/health`, `/api/fetch` and the device
broker; the page discovers them and routes CDSE range reads through the proxy
(`src/backend-config.ts`, `src/worker/runner/raster.ts`). What remains is
hosting: publish the handler, commit a `config.json` on the Pages artifact.
This document is the normative contract for those endpoints.

**What the backend is not.** It never unlocks browser OAuth on CDSE (ADR-0010:
no redirect-URI field, dynamic registration closed — no backend can fix that),
it is never required (ADR-0009: the page on GitHub Pages works with no backend),
and it never stores state (no credential, no session, no KV). It is an optional
accelerator for exactly two jobs the static page cannot do alone:

1. **Byte proxy** — rescues #14's CORS gap: CDSE presigned result assets on
   `s3.waw3-1.openeo.v1.dataspace.copernicus.eu` send no `Access-Control-*`
   headers, so a browser can list a job's results but cannot fetch the GeoTIFF.
2. **Device-flow broker** — removes ADR-0010's terminal command and the paste
   step by starting the device grant server-side and relaying the token to page
   memory. `docs/openeo-device-login.md` stays the always-available fallback.

## 1. Byte proxy

`GET /api/fetch?url=<urlencoded>` — **authorless**. Presigned S3 asset URLs are
self-authorizing (the signature in the query *is* the authorization), so the
proxy holds no token and no credential. Security posture: the proxy is a byte
pipe, not a gate — anyone with the URL can call the upstream directly; the
proxy only exists because the browser cannot (missing CORS headers). What
bounds the abuse surface is the allowlist: the proxy will only ever touch
CDSE-hosted asset bytes, and the page that knows useful presigned URLs is
already the one that fetched them.

**Allowlist** — checked against the parsed URL's hostname **before any DNS
work or upstream fetch**; a miss is refused with `403` (never resolved, never
proxied). Expressed as hostname-suffix rules over the CDSE result-asset
families:

- `*.s3.waw3-1.openeo.v1.dataspace.copernicus.eu` — the presigned result
  buckets (the only host family the page currently gets asset `href`s from).
- `*.dataspace.copernicus.eu` result assets — CDSE asset hosts generally,
  e.g. the `items11/...` result routes, should they ever come into use.

The **openEO API host** (`openeo.dataspace.copernicus.eu`) stays out by
policy: it is already CORS-open (verified in
`research/cdse-openeo-static-origin.md`), so proxying it would add nothing
but a hidden URL. Implementation note: the current middleware realizes the
two families as the single suffix rule `hostname.endsWith(".dataspace.copernicus.eu")`;
carving the API host out explicitly is hosting-day tightening (§6), not a
local-slice requirement — in local dev the browser calls the API host
directly anyway.

**Range pass-through** — a COG window read is a sequence of partial reads, so:

- the `Range` request header is forwarded verbatim to the upstream;
- the upstream status is relayed as-is — `206` with `Content-Range` and
  `Accept-Ranges` reach the browser unmodified, alongside `Content-Type`,
  `Content-Length`, `ETag`, `Last-Modified`;
- the response body is **streamed** through (the upstream `ReadableStream`
  becomes the proxy response body), so memory stays flat regardless of size.

**Caps** — a declared `Content-Length` above the response cap (1 GiB; a COG
scene can be large but not that large) is refused with `502` without
buffering. There is no time cap in the local middleware; hosting platforms
impose their own wall-clock limit, which is the de-facto cap there (§5). No
caching of signed URLs anywhere: every request re-fetches the upstream, and
presigned URLs minted by `getResultsAsStac()` must be used fresh (they expire;
see the CORS research §Result shape).

**CORS** — `Access-Control-Allow-Origin` echoes only the allowlisted caller
origins: `https://zhu181.github.io` (Pages) and `http(s)://localhost:*` /
`127.0.0.1:*` (dev). Unknown origins get no CORS headers at all; `OPTIONS`
preflights answer `204` with `Allow-Methods: GET, POST, OPTIONS` and
`Allow-Headers: Content-Type, Range`.

## 2. Device-flow broker

The broker serves the device grant from a serverless function. **Documented
default target: Cloudflare Workers.** The handler is Workers-shaped by design
(one `fetch(Request, env)` entry, Web Crypto only, zero Node imports —
`server/backend.ts` `export default { fetch }`), so it drops into a Cloudflare
Worker module unchanged. A Vercel Edge Function works too (the same default
`fetch(Request)` signature), and is noted as the documented alternative; host
choice is a hosting-day decision, deferred in #16.

Two endpoints, both credential-free (the client id is the openEO default
public client, public by definition). A third was considered and rejected on
2026-12-10: a `POST /api/password-token` that would exchange a CDSE username/password for an access
token (`grant_type=password` works on `cdse-public`, and the endpoint is CORS-open, so it would
work — see ADR-0010's addendum). It is not built because the broker would then be a password
relay: a compromised Worker becomes a credential harvester, and the device flow already removes the
terminal step without ever seeing a password:

- `POST /api/device/start` (no body) → the broker generates the PKCE
  `code_verifier` / `code_challenge` (`S256` — mandatory on CDSE; the endpoint
  answers `Missing parameter: code_challenge_method` without it), relays CDSE's
  device-authorization endpoint on the default public client, and returns:

  ```json
  { "device_code": "…", "user_code": "…", "verification_uri": "…",
    "verification_uri_complete": "…", "interval": 5, "expires_in": 600,
    "code_verifier": "…" }
  ```

  A server-side caller sends no `Origin` header, so the per-client origin
  whitelist that blocks the browser (ADR-0010 probe table) does not apply.
- `POST /api/device/token { "device_code": "…", "code_verifier": "…" }` →
  relays CDSE's token endpoint (device grant + verifier) and returns the
  response **with the status relayed as-is**: `400 authorization_pending` and
  `slow_down` are expected polling traffic, not failures. The page polls at
  `interval` until `200` hands back the `access_token`.

Endpoint facts, verified live (issue #16 comment): the device/token endpoints
live on the Keycloak issuer
(`https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/auth/device|token`),
not on the openEO API host (`/openeo/1.2/auth/device` 404s), and Keycloak
wants a **form-encoded** body — a JSON body 500s. Both are resolved via the
OIDC discovery chain (`openeo/1.2` → `/credentials/oidc` → issuer →
`.well-known/openid-configuration`).

**Token handover.** The `access_token` lands in page memory only and follows
exactly the rules of `docs/ctx-api.md` §6 and the runbook ("Rules the
implementation must keep"): never `localStorage`/`sessionStorage`/`IndexedDB`,
never the URL, never logged; `ctx.openeo.connect(accessToken)` takes the raw
token (the `oidc/…` header wrapping is owned by the openEO client, runbook
§3b); the approval step in the user's browser remains.

**Why the broker cannot become a token store.** It is stateless by
construction, not by policy: the broker generates no durable state — the
pending grant (`device_code` + `code_verifier`) is handed to the page and
lives in page memory; the broker holds no map of in-flight grants, writes no
KV, and has no credential to persist (public client id only). The access
token transits through the token endpoint's relay response and is never
inspected, transformed, or written down by the broker. Nothing exists to
store, so the KV / session-lifecycle / multi-isolate questions never arise —
and a compromise of the function yields no secrets, only another anonymous
relay. Rejected alternatives and the standing `client_credentials` argument
are in ADR-0011 ("Considered and rejected").

## 3. Feature-detection contract

Discovery is runtime, two-stage, and fail-safe:

1. **Find the backend.** At boot the page fetches `<BASE_URL>config.json`
   (page origin). Bare schema: `{ "backendUrl": "https://…" }`. **No
   `config.json` is committed** — the default `dist/` ships backend-free,
   which is what the no-backend Playwright test asserts by construction.
   Any non-200, malformed JSON, missing `backendUrl`, or network error ⇒
   **no backend**: one `console.warn`, and every backend-accelerated path
   falls back (paste box for login, direct fetch for CORS-open hosts).
   A half-written optional backend must never take the page down.
2. **Probe the backend.** `GET {backendUrl}/api/health` → `200` with a
   schema version: `{ "version": 1 }` (integer, bumped only if the
   endpoint contract itself changes — the app version lives elsewhere;
   #16's "no version in config.json" YAGNI decision stands, the version
   has a stable home here instead). The page treats a non-200 or
   version-mismatch the same as stage-1 absence: degrade to no-backend
   with one `console.warn`. The probe is also the deployment smoke check
   (`curl {backendUrl}/api/health` right after a deploy) and guards against a
   stale deployment being trusted by a newer page. `src/backend-config.ts`
   applies both stages; `tests/backend-config.test.ts` covers 404, malformed
   config, unreachable health, health 5xx and a version mismatch.

**The rule that governs everything:** the backend's absence must never block
a feature. Every backend-accelerated path has a no-backend fallback, and
**both directions are tested**:

- login: broker button when configured, paste box always (never hidden when
  a backend exists — a broken backend must not leave the user without a
  login path);
- result bytes: proxy fetch for CORS-blocked presigned assets, direct fetch
  for CORS-open hosts (the two-way criterion on #14) — `assetUrl()` in
  `src/worker/runner/raster.ts` rewrites to `/api/fetch` only for
  `*.dataspace.copernicus.eu` asset hosts, never for the openEO API host, and
  only when a backend is configured; `tests/raster-asset-url.test.ts` pins
  both directions and the no-backend passthrough;
- acceptance wiring: `docs/acceptance.md` §1 (smoke test asserts the
  backend-absent page offers only the paste box) and §4 item 5 (backend-absent
  path is an explicit manual checklist item, plus the "paste box never
  hidden" check with a backend configured).

UI when present: "Log in with Copernicus" (broker) is primary, the collapsed
"Paste a token instead" details stays secondary.

## 4. Shape and local dev

- One handler, one shape: `server/backend.ts` is a single
  `fetch(Request, env)` using only Web APIs — no Node imports — so the same
  file is the dev middleware payload and the future Worker module.
- Local slice: a Vite plugin in `vite.config.ts` (`apply: "serve"`,
  `configureServer` middleware) mounts the handler on `/api/*`, same origin
  as `vp dev`. One toolchain, one dev command (ADR-0008) — `wrangler dev` as a
  second process is rejected. Build output is unaffected: `vp build` ships no
  backend. To exercise the backend locally, drop an untracked
  `public/config.json` with `{ "backendUrl": "http://localhost:5173" }`
  (gitignored; omit it to test the no-backend path — that is the default, and
  the middleware then answers a real `404` for `config.json` instead of
  letting Vite's SPA fallback hand discovery an `index.html`).
- `env` is unused locally; on Cloudflare it is where platform knobs (e.g.
  allowlist overrides) would arrive, not secrets — there are none to keep.

## 5. Deployment notes

- **Page**: GitHub Pages, static, base `/cloud-wasm-gis/` (ADR-0009). The
  Pages deploy never changes: no `config.json` committed, so the default
  artifact is backend-free and the smoke test stays green.
- **Backend**: optional, on any host — **documented default: Cloudflare
  Workers** (the handler drops in unchanged). `wrangler.toml` at the repo root
  points `main` at `server/backend.ts` with no bindings, no KV and no secrets;
  `npm run backend:dry-run` bundles it locally (7 KiB) and
  `npm run backend:deploy` ships it. Vercel Edge Functions remain the noted
  alternative (same `fetch(Request)` shape, adapter only).
- **Workers Builds (the recommended CI/CD)**: connect the repository to the Worker once —
  Workers → `cloud-wasm-gis-backend` → Settings → Build → Connect Git repository — and Cloudflare
  builds and deploys on push, with no API token anywhere. The form takes exactly:

  | field | value |
  |---|---|
  | build command | `npm ci` (the repo's `postinstall` vendors the two wasm binaries; local copy only) |
  | deploy command | `npx wrangler deploy` |
  | root directory | `/` |
  | build watch paths — include | `server/*`, `wrangler.toml`, `package.json`, `package-lock.json` |
  | production branch | `main` |
  | preview builds | on (`npx wrangler preview`), which gives a preview URL and a PR comment per branch |

  Environment: `NODE_VERSION=22` (the repo declares `engines.node >= 22`). Workers Builds runs
  `build` then `deploy` only — it does not run the test suite, which stays GitHub Actions' job
  (`pages.yml` runs `vp test` before the build, `backend.yml` bundles on every `server/**` change).
  Keep it that way: the Playwright suite needs a browser, and a deploy that also has to pass it
  would spend Cloudflare build minutes on tests that already gate the page.
- **Deploy pipeline (the alternative)**: `.github/workflows/backend.yml` runs on any change to
  `server/**` or `wrangler.toml`. It always bundles (so a Node import or a stray `env` write fails
  without an account) and smokes the deployed `/api/health` when `BACKEND_URL` is set. Its deploy
  step is now **opt-in behind the repository variable `DEPLOY_BACKEND_VIA_ACTIONS=true`**, so it
  cannot race Workers Builds: with Builds connected, leave the variable unset and do not add
  `CLOUDFLARE_API_TOKEN` at all. Choose this path only if the repository must stay deployable
  without a git integration (it needs the secrets `CLOUDFLARE_API_TOKEN` with Workers:Edit and
  `CLOUDFLARE_ACCOUNT_ID`, which is already set).
- **Deployed instance (2026-12-09)**: `https://cloud-wasm-gis-backend.3092268416.workers.dev`,
  version `89e798cc-7478-4da5-a011-79bd37864410`, deployed by hand with `npx wrangler deploy` after
  `npx wrangler login` (OAuth, no API token). Health, CORS/preflight and allowlist behaviour were
  curled through a local egress proxy — `*.workers.dev` is not reachable directly from the author's
  network, which is a network fact, not a Worker one. To let CI redeploy it, add the two secrets
  below; the deploy step already exists and skips while they are absent
  (only `CLOUDFLARE_API_TOKEN` is still missing — the account id is set).
  **The page uses it**: repository variable `BACKEND_URL` points at that URL, so
  the Pages build writes `dist/config.json` and the live site at
  `https://zhu181.github.io/cloud-wasm-gis/` renders the broker button next to
  the paste box (verified against the deployed pair, not a stub). Unsetting the
  variable restores the tested no-backend default on the next build.
- **Configuring the page**: hosting a backend means putting a `config.json`
  with `{"backendUrl": "https://<host>"}` into the Pages artifact. This repo
  injects it at build time from the repository **variable** `BACKEND_URL`
  (Settings → Actions → Variables) — unset, no file is written and the tested
  no-backend default ships. Deliberately not a committed file: a regression in
  the deploy must not be able to break discovery for everyone, and
  `public/config.json` is gitignored for the local case (§4).
- **CORS**: the backend must echo only `https://zhu181.github.io` (and
  `http(s)://localhost:*` for dev) as `Access-Control-Allow-Origin`, with
  `Vary: Origin`, `Allow-Methods: GET, POST, OPTIONS`,
  `Allow-Headers: Content-Type, Range`, and
  `Access-Control-Expose-Headers: content-range, content-length,
  accept-ranges, etag, last-modified` — without the last one a cross-origin
  reader cannot see `Content-Range`, so it cannot learn the asset size. Credentials are never involved, so
  no `Allow-Credentials`; a wildcard `*` is not used so the allowlist stays
  explicit.
- **Rate limiting / abuse** (hosting-day, deferred in #16): the start
  endpoint is credential-free, so an open relay costs rate limits, not
  secrets. A per-IP rate limit on `POST /api/device/start` is the first
  thing to add on a real host; nothing in the contract depends on it.

## 6. Hosting-day tightening (noted, not scheduled)

- Carve `openeo.dataspace.copernicus.eu` (and `identity.…`) explicitly out of
  the proxy allowlist so the suffix rule and the stated policy coincide.
- Rate limits per §5; a second deploy pipeline; the map doc's
  "zero self-hosted backend" line gets its amendment note when #1 is next
  touched.

## 7. Model proxy (opt-in)

The Plan panel's Propose tab asks a model for a plan only when a reader allows
it for the session (design: `docs/design/ai-tools.md`). The request goes to this
proxy, never to a provider from the page, so the key and the quota stay here.

`POST /api/ai/complete`

```json
{ "tool": "writeTask", "input": { "bbox": [-71.5, 42.2, -71.2, 42.4], "goal": "burn scar last August" } }
```

→ `200 { "envelope": "..." }`, where the envelope is exactly the model's text
including the `BEGIN_GIS_PLAN_V1` … `END_GIS_PLAN_V1` markers. The page decodes
it with the worker's own validator (`src/ai/envelope.ts`), so a malformed or
over-long answer fails closed — it is shown as text, never run.

Status codes the page distinguishes: `429` → "quota is spent right now";
any other non-2xx → "could not produce a plan"; no response at all →
"did not answer". In each case the page falls back to the naked plan it
computed locally before asking.

The proxy holds the provider key and the per-user budget; both are deployment
state, not bundle state. Rate-limit before spending, the same way §1 limits
asset fetches.
