# #14 resolution evidence — openEO result bytes (job `j-2612080814494f53998a8b06d00cfd43`)

Measured 2026-12-08, job created/submitted/polled via the device-flow token (docs/openeo-device-login.md).
Job: NDVI, `SENTINEL2_L2A` (CDSE collection id is uppercase `SENTINEL2_L2A`; `ndvi` takes `red`/`nir`
band-name params, not `red_band`/`nir_band`), AOI 13.00–13.01 / 52.00–52.01, 2025-06-01→06-15.
Result: 8 assets `openEO_<date>Z.tif`, ~30 KB each; presigned links carry `X-Amz-Expires=86400` (24 h)
plus `X-Proxy-Head-As-Get=true` and `X-Amz-Security-Token`.

## Probe results (fresh, this job)

1. **S3 result asset, plain GET with a browser `Origin`** → `200`, `Access-Control-Allow-Origin: *`,
   `Content-Length: 30228`, `Content-Type: image/tiff`. **Whole-file result downloads work from a browser.**
   This supersedes the harsher #6 reading ("no `Access-Control-*` at all"): GETs on these presigned
   asset URLs are CORS-readable; only `OPTIONS` preflights fail.
2. **S3 asset, GET with `Range: bytes=0-1023`** → `206 Partial Content` + `Content-Range: bytes 0-1023/30228`
   + `ACAO: *` — but the **preflight** (`OPTIONS` with `Access-Control-Request-Headers: range`) answers
   `404` with no `Access-Control-*`, so a `Range`-carrying `fetch()` is still blocked in the browser
   (Range is not CORS-safelisted). Consequence: windowed reads of *results* cannot use direct Range fetches.
3. **`items11` per-asset secure-key route** (from the result payload's `links`, `rel=item`,
   `…/results/items/{user_b64}/{asset_sk}/{asset}.tif?expires=<unix>`; the per-item link expiry was ~9 days):
   `200`, `Content-Type: application/geo+json` — it serves the **STAC Item**, not bytes. The Item's asset
   `href` is the same presigned S3 URL. `user_base64` is opaque (decodes to a JSON-ish string, not the user id;
   the canonical link's base64 *does* decode to `f342eadd-…` the user id).
4. **Canonical route** (`…/results/{user_b64}/{secure_key}`, `rel=canonical`) + `/openEO_2025-06-03Z.tif`:
   `403 {"code":"CredentialsInvalid"}` with and without the openEO bearer token; dropping `/items/`
   from the per-asset route → `404`. **The API host is metadata-only for results; no byte route exists.**
5. **Proxy arm** (`server/backend.ts` middleware, live dev server): `GET /api/fetch?url=<presigned S3>`
   with `Range: bytes=0-1023` and `Origin: http://localhost:5173` → preflight `204` (correctly echoed),
   then **`206 Partial Content`**, `Content-Range: bytes 0-1023/30228`, `image/tiff`, ACAO echoed.
   Allowlist verified: `/api/fetch?url=https://example.com/x` → `403`.

## Verdict

- **Route arm: dead.** `items11` = STAC item API; canonical secure-key route refuses credentials.
- **Byte arm: alive on two paths.** (a) *No-proxy*: whole-file GET of a result asset works from the
  browser (ACAO `*`); fine for small results, decode locally, no Range needed. (b) *Proxy*: `206` windowed
  reads through `/api/fetch` per docs/thin-backend.md. M3's punchline (result raster on screen) stands.
