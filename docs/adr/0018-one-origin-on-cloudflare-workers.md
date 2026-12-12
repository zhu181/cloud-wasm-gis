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
| thin backend | `cloud-wasm-gis-backend` (`server/backend.ts`) | reached only through the site Worker's `BACKEND` binding; its temporary custom domain was detached at the 2026-12-12 cutover |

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

- No CORS for the page's own API calls, and no `BACKEND_URL` repository variable. The backend's CORS
  allowlist is `https://gis.zhu12345.us.ci` and localhost only; the GitHub Pages origin was removed
  when Pages was retired.
- `/api/*` is part of the site Worker. If the binding is unavailable the Worker returns
  `502 {"error":"backend unavailable"}`; the page's health probe then falls back to the paste-box
  path (ADR-0011).
- `crossOriginIsolated` remains **false** by default: Static Assets can set response headers, but this
  change does not add COOP/COEP/CSP. The no-`SharedArrayBuffer` constraint from ADR-0009 still holds.
- Both Workers run with `workers_dev = false` and preview URLs disabled. The custom domain
  `gis.zhu12345.us.ci` is the only public surface; the backend's custom domain was detached and
  `cloud-wasm-gis-backend.zhu12345.us.ci` no longer resolves.
- The rate-limit binding is live but its counters are per location and approximate. A 2026-12-12
  burst probe was inconclusive because Cloudflare WAF/protection can answer first, so the limit is
  **not** claimed as a verified global quota; a strict worldwide counter needs a Durable Object.
- Deploys move from `pages.yml` to `.github/workflows/deploy.yml`: check → unit tests → build →
  Playwright → write `{"backendUrl":""}` → Wrangler dry run → deploy → smoke `/api/health` and `/`.
  The workflow requires `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; a missing token is a hard
  failure, not a skipped deploy.
- GitHub Pages was removed after the first verified Cloudflare deploy (run `48983060493`): the
  workflow was deleted, Pages was disabled, and `https://zhu181.github.io/cloud-wasm-gis/` is no
  longer a deployment target.
- Rollback is a route change: re-attach a hostname (and re-enable `workers_dev` if needed) for the
  backend, or point `gis.zhu12345.us.ci` back at a previous site version. The Pages artifact is gone;
  rolling back to it would mean restoring the workflow and a `/cloud-wasm-gis/`-based build.
