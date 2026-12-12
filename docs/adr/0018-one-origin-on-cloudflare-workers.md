# Serve the page and the API from one Cloudflare Worker origin

Status: **Accepted.** (2026-12-12). Supersedes [ADR-0009](0009-github-pages-hosting.md).

The page used to be static files on GitHub Pages and the optional thin backend was a second origin on
`*.workers.dev`. That split made every frontend change pay CORS twice: the backend had to allowlist the
Pages origin exactly, and the page had to discover a backend URL from `config.json`. It also left the
site without a place to add response headers or a same-origin proxy, and the Workers free hostname was
unreachable from the author's network.

## Decision

Deploy the static build as **Cloudflare Workers Static Assets** on the custom domain
`https://gis.zhu12345.us.ci/`, and keep the backend Worker separate but **private behind a service
binding**:

| piece | Worker | public surface |
|---|---|---|
| page + same-origin `/api/*` | `cloud-wasm-gis` (`server/static.ts`) | `https://gis.zhu12345.us.ci/` |
| thin backend | `cloud-wasm-gis-backend` (`server/backend.ts`) | reached only through the site Worker's `BACKEND` binding after cutover; its custom domain is a temporary diagnostic surface until the site is verified |

`wrangler.assets.toml` is the source of truth: `dist/` is the assets directory, `/api/*` runs the
Worker first, the SPA fallback serves `index.html`, `gis.zhu12345.us.ci` is a custom domain, and
`BACKEND` is a service binding to `cloud-wasm-gis-backend`. There is **no Cloudflare Pages project**.

The site Worker forwards `/api/*` to `env.BACKEND.fetch(request)` and everything else to
`env.ASSETS.fetch(request)`. The browser therefore sees one origin. The build writes
`dist/config.json` as `{"backendUrl":""}`; `src/backend-config.ts` treats the empty string as
same-origin and probes `/api/health` relative to the page. The raster path has the same rule: only
`null`/`undefined` means "no backend"; an empty string still builds `/api/fetch?...`.

## Why not Cloudflare Pages

Pages would also give a custom domain, but it adds a second deployment surface (project, direct
upload or Git integration, preview URLs) without removing the cross-origin hop unless the API is
also bound to the same project. Static Assets is the Worker-native shape, supports the service
binding, and is already covered by the Wrangler path the backend uses. The migration also avoids
changing the frontend's runtime discovery contract beyond the empty-string sentinel.

## Rate limiting

The site Worker applies a Workers Rate Limiting binding to every `/api/*` request except
`OPTIONS` and `/api/health`: **600 requests per 60 seconds per client IP**, `namespace_id =
"20261212"`, JSON `429` with `Retry-After: 60`. It fails open if the limiter throws.

This is deliberately not described as a global quota. Cloudflare's Workers rate-limit counters are
per location and approximate; a worldwide counter would need a Durable Object. For this prototype
the limit removes the trivial open-relay case while keeping the deployment codified.

## Consequences

- No CORS for the page's own API calls, and no `BACKEND_URL` repository variable. The backend still
  allows `https://gis.zhu12345.us.ci`, `https://zhu181.github.io` (transition only) and localhost so
  the old page keeps working until Pages is removed.
- `/api/*` is part of the site Worker. If the binding is unavailable the Worker returns
  `502 {"error":"backend unavailable"}`; the page's health probe then falls back to the paste-box
  path (ADR-0011).
- `crossOriginIsolated` remains **false** by default: Static Assets can set response headers, but this
  change does not add COOP/COEP/CSP. The no-`SharedArrayBuffer` constraint from ADR-0009 still holds.
- The site Worker is also available at its `*.workers.dev` preview URL. That is the pre-cutover test
  surface; the custom domain is the production surface.
- The backend's custom domain exists only to diagnose the binding during cutover. Once the site
  Worker's `/api/health`, proxy path and rate limit are verified, detach that custom domain and set
  the backend's `workers_dev = false` (and the site Worker's) so the service binding is the only
  public path. Re-enabling the hostnames is part of the rollback, not the steady state.
- Deploys move from `pages.yml` to `.github/workflows/deploy.yml`: check → unit tests → build →
  Playwright → write `{"backendUrl":""}` → Wrangler dry run → deploy → smoke `/api/health` and `/`.
  The workflow requires `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; a missing token is a hard
  failure, not a skipped deploy.
- GitHub Pages is removed only after the first verified Cloudflare deploy. Until then the old Pages
  build remains the fallback; the Pages workflow must not run a `/`-based build, because its project
  path is `/cloud-wasm-gis/`.
- Rollback is one DNS/route change: detach `gis.zhu12345.us.ci` from `cloud-wasm-gis` and point the
  frontend back at the still-deployed backend, reattaching its custom domain if it was already
  removed. The old Pages artifact is untouched until removal.
