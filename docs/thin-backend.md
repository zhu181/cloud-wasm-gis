# Optional thin backend — authorless byte proxy + device-flow broker

Status: **implemented and deployed as a service-bound Worker** (resolves #16,
follows ADR-0011). `server/backend.ts` (the Workers-shaped handler) plus the
dev-only Vite middleware in `vite.config.ts` serve `/api/health`, `/api/fetch`
and the device broker. The production page reaches them on its own origin:
`server/static.ts` forwards `/api/*` to the `BACKEND` service binding
(ADR-0018), and `src/backend-config.ts` plus `src/worker/runner/raster.ts`
consume the empty-string same-origin config. This document is the normative
contract for those endpoints.

**What the backend is not.** It never unlocks browser OAuth on CDSE (ADR-0010:
no redirect-URI field, dynamic registration closed — no backend can fix that),
it is never required (the page, worker, and whole-file read path still work
when `/api/*` answers 502), and it never stores state (no credential, no
session, no KV). It is an optional accelerator for exactly two jobs the static
page cannot do alone:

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
origins: `https://gis.zhu12345.us.ci` (the site Worker), `https://zhu181.github.io`
(the old Pages origin, transition only) and `http(s)://localhost:*` /
`127.0.0.1:*` (dev). Unknown origins get no CORS headers at all; `OPTIONS`
preflights answer `204` with `Allow-Methods: GET, POST, OPTIONS` and
`Allow-Headers: Content-Type, Range`. The normal page path does not depend on
these headers: the browser talks to `gis.zhu12345.us.ci` only, and the service
binding forwards the request server-side. The allowlist remains for the
transition and for diagnostics against the backend's own domain.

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

- **Page**: Cloudflare Workers Static Assets, `cloud-wasm-gis`, defined in
  `wrangler.assets.toml` (ADR-0018). `dist/` is served at
  `https://gis.zhu12345.us.ci/`, at the domain root, so `base` is `/`. `/api/*`
  runs `server/static.ts` first and everything else falls through to the assets
  binding. There is no Cloudflare Pages project and no committed
  `public/config.json`; the deploy writes `dist/config.json`.
- **Backend**: optional, on any host — **documented default: Cloudflare
  Workers** (the handler drops in unchanged). `wrangler.toml` at the repo root
  points `main` at `server/backend.ts` with no bindings, no KV and no secrets;
  `npm run backend:dry-run` bundles it locally (7 KiB) and
  `npm run backend:deploy` ships it. In production the site Worker reaches it
  through the `BACKEND` service binding; its own custom domain is a temporary
  diagnostic surface and is detached once the site is verified, leaving the
  binding as the only public path. Vercel Edge Functions remain the noted
  alternative (same `fetch(Request)` shape, adapter only).
- **Workers Builds (the recommended backend CI/CD)**: connect the repository to the Worker once —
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
  (`deploy.yml` runs `vp test` before the site build, `backend.yml` bundles on every `server/**`
  change). Keep it that way: the Playwright suite needs a browser, and a backend deploy that also
  has to pass it would spend Cloudflare build minutes on tests that already gate the page.
- **Deploy pipeline (the backend alternative)**: `.github/workflows/backend.yml` runs on any change
  to `server/**` or `wrangler.toml`. It always bundles (so a Node import or a stray `env` write
  fails without an account) and smokes the deployed `/api/health` when `BACKEND_URL` is set. Its
  deploy step is now **opt-in behind the repository variable `DEPLOY_BACKEND_VIA_ACTIONS=true`**,
  so it cannot race Workers Builds: with Builds connected, leave the variable unset and do not add
  `CLOUDFLARE_API_TOKEN` at all. Choose this path only if the repository must stay deployable
  without a git integration (it needs the secrets `CLOUDFLARE_API_TOKEN` with Workers:Edit and
  `CLOUDFLARE_ACCOUNT_ID`, which is already set).
- **Site deploy**: `.github/workflows/deploy.yml` runs on `main`, builds `dist/`, writes
  `{"backendUrl":""}`, deploys `wrangler.assets.toml` with `CLOUDFLARE_API_TOKEN` +
  `CLOUDFLARE_ACCOUNT_ID`, then smokes `/api/health` and `/`. A missing token is a hard failure;
  `npm run site:dry-run` is the local bundle check. The token needs Workers Scripts:Edit, Workers
  Routes:Edit, and DNS:Edit on the zone so Wrangler can attach `gis.zhu12345.us.ci`.
- **Deployed backend (2026-12-12)**: `https://cloud-wasm-gis-backend.zhu12345.us.ci`, TLS 1.3 with
  a Google Trust Services certificate, `GET /api/health` → `200 {"version":1}`, and the CDSE proxy
  returns real catalogue JSON. The older `*.workers.dev` hostname still exists for rollback; it is
  unreachable directly from the author's network, which is a network fact, not a Worker one. The
  page no longer discovers the backend by URL: `dist/config.json` is `{"backendUrl":""}`, which
  `src/backend-config.ts` resolves to `/api/health` on the page's own origin.
- **Configuring the page**: same-origin is the production config, written by the deploy workflow.
  A local backend still uses an untracked `public/config.json` with
  `{"backendUrl": "http://localhost:5173"}` (§4). Do not reintroduce `BACKEND_URL`: with the
  service binding the backend has no public frontend URL to configure.
- **CORS**: the backend echoes `https://gis.zhu12345.us.ci` and, during the transition,
  `https://zhu181.github.io`; dev uses `http(s)://localhost:*`. It sends `Vary: Origin`,
  `Allow-Methods: GET, POST, OPTIONS`, `Allow-Headers: Content-Type, Range`, and
  `Access-Control-Expose-Headers: content-range, content-length, accept-ranges, etag,
  last-modified` — without the last one a cross-origin reader cannot see `Content-Range`, so it
  cannot learn the asset size. Credentials are never involved, so no `Allow-Credentials`; a
  wildcard `*` is not used so the allowlist stays explicit. Same-origin calls through the site
  Worker do not need any of this; keep it until Pages is removed.
- **Rate limiting / abuse**: `server/static.ts` applies a Workers Rate Limiting binding to every
  `/api/*` request except `OPTIONS` and `/api/health`: 600 requests per 60 seconds per client IP,
  JSON `429` with `Retry-After: 60`, fail-open if the limiter throws. The counter is per Cloudflare
  location and approximate, not a worldwide quota; a strict global limit would need a Durable
  Object. The device-start endpoint still gets the benefit without any state in the handler.

## 6. Hosting-day tightening (noted, not scheduled)

- Carve `openeo.dataspace.copernicus.eu` (and `identity.…`) explicitly out of
  the proxy allowlist so the suffix rule and the stated policy coincide.
- Remove `PAGES_ORIGIN` from `server/backend.ts` after GitHub Pages is deleted.
- Detach `cloud-wasm-gis-backend.zhu12345.us.ci` and set the backend's
  `workers_dev = false` after the site Worker's health, proxy and rate-limit
  paths pass, so the backend is service-binding-only. Re-enabling the hostname
  is part of rollback, not the steady state.
- Consider a Durable Object if the rate limit must be a single global counter,
  and COOP/COEP/CSP now that the site Worker can set headers.
- The map doc's "zero self-hosted backend" line gets its amendment note when #1
  is next touched.
