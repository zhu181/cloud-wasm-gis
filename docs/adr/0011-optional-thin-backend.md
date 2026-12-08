# Optional thin backend: authorless byte proxy, stateless device broker

Status: **Accepted.** Amends ADR-0009 (Pages cannot host a function — still true; the backend is optional and lives elsewhere) and extends ADR-0010 (the pasted device-flow token remains the documented, always-available login). Spec lives in issue #16.

The prototype's promise is a static page with no backend and no key. A grilling session on 2026-12-07 asked what a *thin* backend could honestly add without breaking that promise. Two constraints bound the answer: **no backend can unlock browser OAuth on CDSE** — the blocker in ADR-0010 is that CDSE exposes no redirect-URI field and dynamic registration is closed, and a Worker at any origin is still an unregistered `redirect_uri`; and GitHub Pages cannot host a function (ADR-0009), so any backend is a second origin with its own account, deploy, and CORS surface.

**Decision**

The backend is an **optional accelerator, never required**. The deployed page still passes its tests and still works via the pasted-token path with no configuration; M3's acceptance line does not change. Two endpoints, one Workers-shaped handler (single `fetch(Request, env)`, Web Crypto only, no Node imports so it drops into a Cloudflare Worker later), behind same-origin `/api/*`:

1. **Authorless byte proxy** (built first) — `GET /api/fetch?url=<encoded>` rescues the #14 CORS gap: CDSE's presigned result assets send no `Access-Control-*` headers, so a browser can list a result but not fetch its GeoTIFF. Presigned URLs are self-authorizing, so the proxy holds **no credential and no token**: it is a byte pipe, host-allowlisted (checked before any DNS work) on `*.s3.waw3-1.openeo.v1.dataspace.copernicus.eu` and `*.dataspace.copernicus.eu` result assets, forwarding `Range` and preserving `206`/`Content-Range`/`Accept-Ranges` so a COG window read works. The openEO API host stays out — it is already CORS-open; proxying it would only hide a URL.
2. **Stateless device-flow broker** (second) — removes the terminal command and the paste step. `POST /api/device/start` generates the PKCE `code_verifier`/`code_challenge` (S256 is mandatory on CDSE) and relays CDSE `/auth/device` on the default public client — a server-side caller has no `Origin` header, so the per-client origin whitelist that blocks the browser does not apply. `POST /api/device/token { device_code, code_verifier }` relays `/token`. The page holds `device_code` and `code_verifier` in memory alongside the token it eventually receives; the Worker stores **nothing**, so there is no KV, no session lifecycle, and no multi-isolate question. The approval step remains; the token still lands in `ctx.openeo.connect(accessToken)`, untouched.

Discovery is runtime: `fetch(config.json)` at boot, bare `{ "backendUrl": "…" }`, **no file committed** — the default `dist/` ships backend-free, which is what the no-backend Playwright test asserts by construction. Any discovery failure (non-200, malformed JSON, network error) degrades silently to no-backend with one `console.warn`: a half-written optional backend must never take the page down. The paste box is never hidden when a backend exists — a broken backend must not leave the user without a login path.

**Considered and rejected**

- **Standing `client_credentials` credential behind the function**: a Worker secret is no longer "in the public bundle" (the original ADR-0010 objection to service accounts), but the abuse surface becomes an open relay to a paid account's credits.
- **Worker-held pending grants / sessions** (in-memory map or KV): a session lifecycle for a prototype whose selling point is having no state; also ties the broker to a single isolate.
- **Real multi-user accounts**: a product pivot, not a thin function.
- **`wrangler dev` as the local slice**: a second toolchain and a second dev command against ADR-0008. The local slice is a Vite plugin in `vite.config.ts` (`configureServer` middleware) wrapping the Workers-shaped handler; at most a one-hour spike of `@cloudflare/vite-plugin` if runtime fidelity is wanted.
- **Hosting in the first slice**: deferred. Host choice, rate limits, CORS config, and the second deploy pipeline are hosting-day questions; the start endpoint is credential-free, so an open relay costs rate limits, not secrets.

**Consequences**

- "No backend, no key" holds as a *product* invariant, not an absolute: the backend is optional, feature-detected, and its absence is a tested path.
- #14's resolution criterion becomes two-way: a CORS-open CDSE route proven with evidence, **or** the proxy delivering a real COG window read end-to-end for a completed job's presigned asset. Resolved 2026-12-08: the route arm is dead (`items11` serves STAC Items only; the canonical secure-key route answers `CredentialsInvalid`) and the proxy arm is proven (`206` + `Content-Range` through `/api/fetch`, `research/cdse-result-bytes.md`). A no-backend fallback also exists: plain whole-file GETs of result assets are CORS-readable (`ACAO: *`), so small results render without the backend.
- #15 (paste-box spec) is unaffected: the broker is an alternative *entry* to the same token-in-memory state.
- The map's out-of-scope line ("any sidecar, proxy, or API gateway") is amended: the backend is an optional accelerator, not part of the architecture.
