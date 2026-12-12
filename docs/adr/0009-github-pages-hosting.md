# Host on GitHub Pages, with no cross-origin isolation

Status: **Superseded by [ADR-0018](0018-one-origin-on-cloudflare-workers.md)** (2026-12-12). The
rationale below is the historical record for the first deployment.

The prototype has no backend, so it ships as static files: `dist/` is uploaded by a workflow and served from `https://zhu181.github.io/cloud-wasm-gis/`. The project base path (`/cloud-wasm-gis/`) is set once in `vite.config.ts` and mirrored in `playwright.config.ts` so the dev server, the preview server, and the deployed site agree.

**Considered options**

- **Cloudflare Pages / Netlify**: custom headers are possible, so COOP/COEP could be enabled later without moving hosts. Rejected for v1: the deployment story is not the point of the prototype, and a second account is a second thing to lose.
- **Self-hosted with a reverse proxy**: would allow CORS workarounds for CDSE result assets (see ADR-0007), but breaks the no-backend constraint that makes the prototype interesting.
- **A subdomain instead of a project path**: avoids `base`, but produces a URL that no OAuth redirect whitelist has seen yet and does not change any other constraint.

**Consequences**

- `crossOriginIsolated` is `false` **by design**. Anything needing `SharedArrayBuffer`, worker background threads, or Extism is out of scope — which is already why plugins use `browser_wasi_shim` (ADR-0003).
- Every asset URL must be base-path aware; hardcoding `/foo.png` breaks on Pages. Vite's `base` handles imports, and `import.meta.env.BASE_URL` covers the rest.
- Pages cannot set response headers, so no CSP, no COOP/COEP, and no CORS relief for third-party hosts. CORS-blocked resources (CDSE presigned S3, see ADR-0007) stay blocked.
- Deploys are a push to `main`: `vp check` → `vp build` → Playwright against `vp preview` → upload `dist/`. A red gate means no deploy, which is the only release control the prototype needs.
