# Catalogue and data-format reach in the browser (answers #67)

What the three current catalogues, user-supplied STAC endpoints, and the formats in the current stack
actually allow in a browser. Evidence is live HTTP probes on **2026-12-24 (15:52–16:00 UTC)** from a
workstation with direct egress (`curl`, `Origin: https://gis.zhu12345.us.ci`), plus repo source at
`HEAD f0861fd` and first-party docs retrieved 2026-12-24/25. Probes are single-location observations;
CDN/WAF behaviour can vary by region and time. No product choice is made here — that is #73.

## 1. Candidate matrix

Recommendations are evidence-based options for #73, not decisions. "Keyless" means no account, token, or
API key. "Optional backend" means the existing thin byte proxy (`docs/thin-backend.md`) is required.

| Candidate / endpoint | Auth & signing | CORS observed 2026-12-24 | Formats served | Constraints / traps | Recommendation for v1 |
|---|---|---|---|---|---|
| **Earth Search v1 STAC** `https://earth-search.aws.element84.com/v1` | Keyless | Search and collections: `Access-Control-Allow-Origin: *`; OPTIONS 200; POST permitted | STAC metadata; 9 collections | Free-to-use; no published numeric rate limit found; v2 exists and Element84 examples now point at `/v2`; repo pins v1 (`src/catalogue.ts:18`; `src/worker/runner/stac.ts:15`) | **keyless default** (search/metadata) |
| **Earth Search https COGs** — `sentinel-2-l2a`, `sentinel-2-c1-l2a`, `sentinel-2-pre-c1-l2a` | Keyless | Bucket GET 206 + `Access-Control-Allow-Origin: *`; OPTIONS 200; `Accept-Ranges: bytes`; **no `Access-Control-Expose-Headers`** | COG GeoTIFF on `sentinel-cogs.s3.us-west-2.amazonaws.com` / `e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com`; `sentinel-2-l2a` also has `s3://` JP2 bands | Range 206 works; missing `Content-Range` exposure is a browser-visible metadata caveat (see §4); repo's real-network e2e already exercises ES S3 COG (`tests/star-chain.spec.ts:33-35`) | **keyless default** (COG assets) |
| **Earth Search other 6 collections** — `sentinel-2-l1c`, `sentinel-1-grd`, `landsat-c2-l2`, `cop-dem-glo-30`, `cop-dem-glo-90`, `naip` | Keyless metadata; bytes not keyless-readable | Metadata `*`; assets are `s3://` hrefs only. Manual `s3://`→`https` mapping: cop-dem 30m 206 **without any CORS header**; usgs-landsat 403; sentinel-s1-l1c 404 | `s3://` COG (or JP2-only for L1C) | Browser cannot fetch `s3://`; no `alternate` https hrefs in items; default raster picker still returns the `s3://` geotiff asset (`stac.ts:95-103`) | **unsupported** for bytes (metadata only) |
| **Planetary Computer STAC** `https://planetarycomputer.microsoft.com/api/stac/v1` | Keyless | GET collections `Access-Control-Allow-Origin: *`; OPTIONS search 204; POST search 200 `*` | STAC metadata; 144 collections | STAC search is shared infrastructure: no hard per-se limit published (staff, 2023), retry/backoff on 503/504; 144 collections mix COG with non-raster formats | **keyless default** (search/metadata; not wired in repo today) |
| **Planetary Computer SAS** `/api/sas/v1/sign` and `/api/sas/v1/token/<collection>` | Keyless; token expires (`msft:expiry`, `se`) | `Access-Control-Allow-Origin: *`; OPTIONS 204 (`GET`); cache-control `no-store` | Signs asset URLs | Sign per asset was reported to hit 429 after ~10–12 calls even with 1 s spacing (issue #506, 2026-09); staff: request one collection token and reuse for the container; observed TTL ~45 min; docs announce an upcoming 24-hour public SAS policy; unsigned blobs 409 | **keyless default** (direct); **optional backend not available** (allowlist excludes Microsoft hosts) |
| **Planetary Computer signed assets** | Signed URL from SAS | Signed blob GET 206 `*`; OPTIONS 200 echoes origin, `Allow-Credentials: true`; exposes `Accept-Ranges` etc., **not `Content-Range`** | Mostly COG GeoTIFF, but also NetCDF, Zarr, HDF, Parquet, GRIB, GeoPackage, XML/PNG/JSON | Browser can Range-read signed COGs; needs client-side SAS expiry/refresh; whole-file `load()` and `window()` both rely on `Range` for item path | **keyless default** for COG subset; non-COG **unsupported** in v1 |
| **CDSE STAC v1** `https://stac.dataspace.copernicus.eu/v1` (legacy `https://catalogue.dataspace.copernicus.eu/stac`) | Keyless for metadata/search | GET/POST 200 `Access-Control-Allow-Origin: *`; OPTIONS 200; allowed headers include `Range`, `Authorization` | STAC metadata (STAC 1.1.0); 443 collections; assets are JP2/XML/ZIP products and some COG (e.g. CLMS) | Legacy endpoint deprecated 17 Nov 2025; newer STAC 1.1.0 pagination uses a body `token`; WAF 429 reports during heavy paging; quota 2000 requests/min for S3/OData/STAC (`documentation.dataspace.copernicus.eu/Quotas.html`) | **keyless default** (search/metadata; not wired in repo today) |
| **CDSE STAC asset bytes** (`download.dataspace.copernicus.eu/...` or `s3://eodata/...`) | CDSE OIDC bearer token required; unsigned GET 401 `DAT-ZIP-604 Token not found`; assets declare `auth:refs:["oidc"]` | Download host: ACAO `*`, `Allow-Credentials: true`, OPTIONS 204 includes `Authorization`/`Range`; response exposes no `Content-Range`/`Accept-Ranges`; S3 `s3://` not browser-fetchable | JP2, ZIP, XML, some COG | Backend proxy allowlist *would* cover the download host, but `server/backend.ts:106-110` forwards only `Range`, not `Authorization`; no CDSE STAC token flow exists in v1 (device broker is openEO-oriented, `server/backend.ts:18-23`) | **unsupported** in v1 (metadata works; bytes blocked by auth + proxy gap) |
| **CDSE openEO collections** `https://openeo.dataspace.copernicus.eu/openeo/1.2/collections` | Keyless listing | 200 `*`; OPTIONS 204 `*`; exposes `OpenEO-Costs`, `Link`, `Location` | 138 collections | Single response observed 138; openEO pagination not exercised. Listing is not processing; jobs require a session/token | **keyless default** (catalogue listing) |
| **CDSE openEO jobs / results** | CDSE OAuth session required; repo uses device-flow broker (`server/backend.ts:18-23`) or pasted token; script backend sends `Authorization: Bearer oidc/CDSE/<token>` (`src/worker/runner/openeo.ts:107`) | API `*`; result asset presigned S3 GET is CORS-readable but Range preflight gets OPTIONS 404 | Output GTiff, NetCDF, Zarr, Parquet, GeoJSON, PNG, CSV, JSON, CovJSON; input includes FlatGeobuf, GPKG, GTiff | 10,000 free credits/month per Copernicus General user; 12 API requests/min; 2 concurrent API/processing; token active 10 min; windowed reads need backend proxy, whole-file small results can be direct (`docs/adr/0007-openeo-backend-is-cdse.md:17`) | **optional backend** (and account + credits) |
| **User-supplied STAC API endpoint** | Unknown / endpoint-defined; repo has no auth-header field (`stac.ts:121-200` sends only `content-type`) | Unknown; depends on endpoint and every asset host | Unknown; v1 can only consume COG/GeoTIFF over HTTP(S) Range | Repo hardcodes Earth Search URL (`stac.ts:15`; `catalogue.ts:18`) — no runtime base-URL input; backend allowlist is only `*.dataspace.copernicus.eu` and is checked before DNS (`server/backend.ts:30,68-70,102-104`); no config/UI path; even a CORS-open endpoint would need code changes | **unsupported** in v1 (no code path; needs proxy allowlist/auth design before any claim) |

## 2. Live probe evidence

All times UTC on 2026-12-24; probe origin `https://gis.zhu12345.us.ci`. Status/headers below are
representative response lines from the probe run.

### Earth Search

- `OPTIONS /v1/search` (ACRM `POST`, ACRH `content-type`) → 200, `Access-Control-Allow-Origin: *`,
  allow methods include POST, allow headers include `Authorization`, `Range` is not advertised for the API
  (irrelevant — Range matters on asset hosts).
- `GET /v1/collections` → 200, 82,397 bytes, `*`, **9 collections**:
  `sentinel-2-pre-c1-l2a`, `cop-dem-glo-30`, `naip`, `cop-dem-glo-90`, `landsat-c2-l2`,
  `sentinel-2-l2a`, `sentinel-2-l1c`, `sentinel-2-c1-l2a`, `sentinel-1-grd`.
- `POST /v1/search` (`sentinel-2-l2a`, bbox `[-122.5,37.7,-122.4,37.8]`, `limit: 1`) → 200 `*`,
  `context.matched` 976, `next` link is `method: POST`, `merge: false`, `body.next` marker; POSTing that
  body returned page 2 (`S2C_10SEG_20261219_0_L2A`), still matched 976. Repo merges the next body
  (`src/worker/runner/stac.ts:121-200`).
- `sentinel-2-l2a` item: band and `visual` assets are
  `https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/.../*.tif` type
  `image/tiff; application=geotiff; profile=cloud-optimized`; `cloud`/`snow` bands are `s3://...jp2`.
  Range GET `bytes=0-1023` with Origin → 206, `*`, `Accept-Ranges: bytes`,
  `Content-Range: bytes 0-1023/252982624`, **no `Access-Control-Expose-Headers`**; asset OPTIONS → 200
  `*`, allow methods `HEAD, GET`, allow headers `range`.
- `sentinel-2-c1-l2a` and `sentinel-2-pre-c1-l2a`: https COGs on
  `e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com` (red/green/blue/visual/nir etc), 206 `*`.
- `sentinel-2-l1c`: **all assets JP2 on `s3://sentinel-s2-l1c/...`** — no COG and no https.
- `sentinel-1-grd`, `landsat-c2-l2`, `naip`, `cop-dem-glo-30`, `cop-dem-glo-90`: all raster assets are
  `s3://` (e.g. `s3://usgs-landsat/...`, `s3://copernicus-dem-30m/...tif`, `s3://naip-analytic/...tif`),
  with no `alternate` https hrefs.
- Manual `s3://` → path-style HTTPS probes:
  - `https://copernicus-dem-30m.s3.amazonaws.com/...tif` → 206 with `Content-Range` but **no CORS headers**;
  - `https://usgs-landsat.s3.amazonaws.com/...QA_PIXEL.TIF` → 403 Forbidden;
  - `https://sentinel-s1-l1c.s3.amazonaws.com/.../iw-vh.tiff` → 404 with `*`.
  Mapping `s3://` to HTTPS therefore does not make those collections browser-readable.
- Element84's own examples now list `https://earth-search.aws.element84.com/v2`
  (`element84.com/earth-search/examples/`); live `/v2` is STAC 1.1.0 and `/v2/collections` returns one
  collection (`sentinel-2-l2a`). Live v1 remained 200 on 2026-12-24. Whether/when v1 is retired is
  **unknown** (no deprecation notice found).

### Planetary Computer

- `GET /api/stac/v1/collections` → 200, 1,778,789 bytes, `*`, **144 collections**.
- `OPTIONS /api/stac/v1/search` → 204, `*`, allow methods `POST`, allow headers `content-type`.
- `POST /api/stac/v1/search` → 200 `*`; `next` link is `method: POST`, body carries
  `token: "next:..."`; POSTing that body returned the next page. Response has no `context.matched`.
- Unsigned blob GET with Range + Origin → **409** `Public access is not permitted on this storage
  account.` (CORS headers present, but the blob is not public).
- `GET /api/sas/v1/sign?href=...` → 200, `*`, `cache-control: no-store`; JSON had
  `href` with `se=2026-12-24T16:40:28Z` and `msft:expiry: 2026-12-24T16:40:28Z` when requested at
  15:55:28Z — **45 min** TTL, matching docs 15–45 min, not the announced 24 h public-SAS policy.
  Signing is keyless and CORS-open; a non-Azure `href` passed through with `msft:expiry: null`.
- `GET /api/sas/v1/token/sentinel-2-l2a` → 200 `*`, `{"token":"...","msft:expiry":"2026-12-24T16:42:39Z"}`
  (~47 min at 15:57:39Z). Staff guidance on issue #506 (2026-09-28/29): avoid per-asset signing; get one
  token per collection/storage container and reuse it; per-asset `sign` calls triggered 429 after
  ~10–12 requests with 1 s spacing.
- Signed blob Range GET → 206, `Accept-Ranges: bytes`,
  `Content-Range: bytes 0-1023/274907051`, `*`, exposes `Accept-Ranges`/`Content-Length`/`ETag` but
  **not `Content-Range`**; OPTIONS signed asset → 200, origin echoed, allow credentials true,
  allow headers `range`.
- PC docs (retrieved via search 2026-12-24; page is a client-rendered SPA):
  - "Anyone can get a token. You do not need to be a registered Planetary Computer user."
  - "Upcoming SAS access policy: All existing API subscription keys will be revoked ... Public SAS
    tokens will have a 24-hour lifetime, without a subscription key. You are responsible for checking
    each token's expiration ... Use the response's `msft:expiry` field, or the SAS token's `se`
    parameter."
  - STAC search rate limits: staff answer in discussion #246 (2023-08-07): no per-se rate limit on
    search endpoints; shared resource; retry with backoff on 503/504.
- Asset formats across the 144 collections (counts of item-asset entries): 487 COG GeoTIFF; 333 NetCDF
  variants; 78 XML; 22 Zarr; 19 HDF; 12 PNG; 10 Parquet; 7 JPEG; 6 GRIB2; 5 JSON; 4 GeoPackage; 1
  geo+json. COG dominates but is not the only format in the catalogue.

### CDSE STAC

- `GET https://stac.dataspace.copernicus.eu/v1/collections?limit=500` → 200 `*`, **443 collections**;
  default page is 10 with `next` offset link; no next at limit 500. Root links from
  `catalogue.dataspace.copernicus.eu/stac` point to the `stac.dataspace.copernicus.eu/v1/...` host.
- `OPTIONS /v1/search` with ACRM `POST`, ACRH `content-type` → 200, `Access-Control-Allow-Origin: *`,
  allow methods `OPTIONS, GET, POST`, allow headers include `Range`, `Authorization`.
- `POST /v1/search` (`sentinel-2-l2a`, same bbox, limit 1) → 200 `*`; `next` link is `method: POST` with
  body token `next:sentinel-2-l2a:...`; POSTing the body returned page 2. Response has no
  `context`; uses `numberReturned`.
- Asset shape: e.g. `AOT_10m` is JP2 at `s3://eodata/...`, with `alternate` HTTPS
  `https://download.dataspace.copernicus.eu/odata/v1/Products(...)/Nodes(...)/$value` and
  `auth:refs:["oidc"]`. Unsigned GET on that HTTPS alternate → **401**
  `{"code":"DAT-ZIP-604","message":"Token not found"}` with `*` and `Allow-Credentials: true`;
  exposed headers are only Cloudflare session headers and `Content-Disposition` (no `Content-Range`).
  OPTIONS on the download host → 204 with `Authorization` and `Range` allowed. A CLMS COG collection
  (`clms_ba_global_300m_daily_v3_cog`) likewise exposes a `s3://eodata/...` COG with an OIDC-protected
  HTTPS alternate (401 unsigned).
- CDSE docs (`documentation.dataspace.copernicus.eu/APIs/STAC.html`): STAC 1.1.0; legacy endpoint
  `https://catalogue.dataspace.copernicus.eu/stac` deprecated from **17 November 2025**; supports CQL2
  filter, query, fields, sort; "limited set of data collections but more will be included".
- CDSE quotas page (`documentation.dataspace.copernicus.eu/Quotas.html`): 2000 requests/min for direct
  S3/OData/STAC; openEO 12 requests/min, 2 concurrent; openEO 10,000 credits/month; token active 10 min.
  Forum report 2026-03-12 (`forum.dataspace.copernicus.eu/t/.../4857`): paging STAC search hit WAF 429
  after roughly 600 items / 5 min.

### CDSE openEO

- `GET /openeo/1.2/collections` → 200 `*`, 138 collections; exposed headers include `OpenEO-Costs`,
  `Accept-Ranges`, `Content-Range`, `Link`, `Location`. Keyless listing.
- `GET /openeo/1.2/file_formats` → 200 `*`; output formats CSV, CovJSON, GTiff, GeoJSON, JSON, PNG,
  Parquet, Zarr, NetCDF; input formats include FlatGeobuf, GPKG, GTiff.
- Jobs require a CDSE OIDC session (`src/worker/runner/openeo.ts:20,26,107,129`); credits are per
  registered CDSE user (10,000/month free tier, `credit_usage.html`). Windowed reads of openEO result
  assets go through the backend proxy because the presigned S3 host's OPTIONS is blocked
  (`docs/adr/0007-openeo-backend-is-cdse.md:17`).

## 3. Format support actually present in the current stack

Only **COG/GeoTIFF** has a read path. Everything else is absent from v1 dependencies and runtime APIs.

- Manifest: `package.json:34-48` has `@cogeotiff/core`, `@developmentseed/geotiff`,
  `@developmentseed/deck.gl-geotiff`, `@developmentseed/deck.gl-raster`, `geolibre-wasm`, MapLibre,
  React. No Zarr, PMTiles, FlatGeobuf, vector, GeoParquet, or NetCDF library is present.
- Runtime capability: `ctx.capabilities` reports `stac: "earth-search-v1"`, `raster: ["cog"]`
  (`src/worker/runner/ctx.ts:183`). `ctx.vector` is reserved in docs but "absent from the runtime and
  from ctx.d.ts until that lands" (`docs/ctx-api.md:233-245`); grep finds no vector implementation in
  `src/worker/runner` or `src/editor/ctx.d.ts`.
- COG read paths (`src/worker/runner/raster.ts`):
  - `window(item)` → default raster asset (`stac.ts:95-103`) → `assetUrl()` → `HttpRangeSource` →
    `GeoTIFF.open({dataSource, headerSource})` (`raster.ts:524-560`, `:386-409`);
  - `window(bytes)` / `window(ArrayBuffer)` → `GeoTIFF.fromArrayBuffer` with fallback to plain striped
    GeoTIFF via `GeoTiffReader` when the file is not tiled (`raster.ts:292-327`);
  - `load(item)` downloads the whole asset and enforces the memory budget (`raster.ts:500-521`);
  - `writeCOG` encodes via pinned `CogBuilder` (`docs/ctx-api.md:160-170`).
- Range contract: header probe 256 KiB doubling to 8 MiB cap, `Range` fetch asserts **206**, and a 200
  reply is `RangeUnsupported` (`range-source.ts`; `docs/ctx-api.md:144-152`). This matches the
  Earth Search / PC / openEO backend-proxied paths above; it also means an arbitrary CORS-open server
  that ignores `Range` will fail rather than silently download whole files.
- What this rules out in v1: JP2 (Earth Search L1C, CDSE L2A assets), Zarr, NetCDF/HDF, GeoParquet,
  PMTiles, FlatGeobuf, GeoPackage, and vector rendering — consistent with the design note
  (`docs/design/frontend-gis-prototype.md:37`, `:224`, `:245`) and openEO's output list (most outputs
  are not readable by v1 even if the job succeeds). COG assets inside CDSE/PC are readable only if the
  bytes themselves are reachable and format-compatible.
- Browser nuance: neither Earth Search S3 nor PC signed blobs nor CDSE download expose `Content-Range`
  (ES/PC still return 206 and `Accept-Ranges`; CDSE download exposes neither). `HttpRangeSource` reads
  `Content-Range` only to populate optional `metadata.size` when present; whether the GeoTIFF library
  needs a known size was not verified here (no `node_modules`; the real-network browser test at
  `tests/star-chain.spec.ts:33-35` does read Earth Search COGs with these headers). Treat "no exposed
  size/range headers" as a server-side caveat, not a proven blocker.

## 4. What the optional thin backend proxies (and refuses)

All from `server/backend.ts` and `docs/thin-backend.md` at `f0861fd`.

- **Allowlist**: `ALLOWED_HOST_SUFFIX = ".dataspace.copernicus.eu"` (`server/backend.ts:30`);
  `handleProxyFetch` checks the parsed URL host against it **before** DNS/fetch and returns 403
  `host not allowlisted (only *.dataspace.copernicus.eu)` on mismatch (`server/backend.ts:88-104`).
  So the proxy covers only CDSE families (openEO API/result assets, CDSE STAC download host).
  It does **not** cover Earth Search (`*.amazonaws.com`, `earth-search.aws.element84.com`), Planetary
  Computer (`*.microsoft.com`, `*.blob.core.windows.net`), or any user-supplied STAC/asset host.
- **Headers forwarded**: only `Range` (`server/backend.ts:106-110`). No `Authorization`, cookies, or
  arbitrary headers. Therefore it can proxy CDSE openEO presigned result URLs (query string in URL)
  and would pass CDSE download-host requests only if the asset URL is accessed without needing an
  OIDC bearer — which is not the case for CDSE STAC assets (unsigned → 401). `docs/thin-backend.md:37-54`
  describes the policy families; implementation currently permits the whole suffix, and docs flag a
  future carve-out of `openeo.dataspace.copernicus.eu` (`docs/thin-backend.md:283-284`; composer note
  at `docs/thin-backend.md:50-54`). The client's `assetUrl()` applies the same suffix rule (minus the
  openEO API host) and only when a backend URL is configured (`raster.ts:386-409`).
- **Limits / response handling**: cap `Content-Length` > 1 GiB → 502 (`server/backend.ts:39,111-114`);
  streams response, relays status including 206; exposes `content-range, content-length,
  accept-ranges, etag, last-modified` and CORS headers (`server/backend.ts:119-123`); CORS echoes only
  site origin `https://gis.zhu12345.us.ci` and local dev origins (`server/backend.ts:54-66`;
  `docs/thin-backend.md:267-274`). No caching (`docs/thin-backend.md:56-71`). No public hostname in prod
  (`docs/thin-backend.md:260-262`).
- **Abuse/rate limiting**: `/api/*` except OPTIONS and `/api/health` consumes a per-IP, per-Cloudflare-
  location limiter: 600 requests/60 s, JSON 429 with `Retry-After: 60`, fail-open on limiter error
  (`server/static.ts:7-12,29,42-66`; `docs/thin-backend.md:275-279`). Approximate and location-local,
  not a global quota. `/api/*` is forwarded to `env.BACKEND.fetch` with 502 on failure
  (`server/static.ts:68-84`).
- **User endpoints**: because the allowlist rejects any non-CDSE host, a user-supplied endpoint would
  be refused by the proxy even if the endpoint itself is CORS-open; conversely if an endpoint is
  CORS-open the browser could call it directly, but no UI/config/code path exists (`stac.ts:15,121-200`
  hardcodes Earth Search; `catalogue.ts:18,20` only two catalogue URLs) and no auth-header support
  exists. Supporting arbitrary endpoints therefore requires a code change plus an explicit
  security/allowlist decision, not just a config flag.

## 5. Search and pagination behaviour to expect

| Catalogue | Search shape | Pagination | Notes |
|---|---|---|---|
| Earth Search v1 | `POST /v1/search` JSON body; `limit` default 20, max 100 in repo (`stac.ts:20-21`) | `links[rel=next]` with `method: POST`, `merge: false`, `body.next` marker | Repo merges next body into original request and supports `token` fallback (`stac.ts:121-200`); `context.matched` present; v1 still live, v2 exists |
| Planetary Computer | `POST /api/stac/v1/search` JSON body (also GET examples) | `links[rel=next]` POST body with `token: next:...` | No `context.matched`; retry/backoff 503/504; fields extension recommended by staff; no numeric search rate limit found |
| CDSE STAC v1 | `POST /v1/search` JSON body; STAC 1.1.0 | `links[rel=next]` POST body with `token: next:...` | No `context`; `numberReturned`; collections page uses `limit`/`offset`; legacy endpoint deprecated 17 Nov 2025; WAF/quota behaviour above |
| CDSE openEO | `GET /collections`; jobs via `POST /jobs` etc. | Collections listing observed 138 in one response; pagination not exercised | Job API requires session; credits/quota apply |
| User-supplied STAC | Not implemented | Not implemented | Would need URL config, pagination adapter, auth header support, CORS/Range policy |

## 6. Traps and open questions for #73

- **Earth Search's picker advertises 9 collections, but only 3 have browser-ready https COGs.** Picking
  `landsat-c2-l2`, `sentinel-1-grd`, `naip`, `cop-dem-*`, or `sentinel-2-l1c` yields `s3://` hrefs that
  fail in `fetch`/Range; the default raster asset helper still selects them. This is a real v1 UX reach
  limit even with keyless Earth Search.
- **Planetary Computer is keyless and CORS-open, but its SAS signing is rate-limited** (429 reports
  after ~10–12 per-asset calls) and token TTL is ~45 min in live probes; use one collection token and
  refresh from `msft:expiry`/`se`. Docs announce a future 24-hour public SAS policy; no subscription-
  key flow should be assumed. The existing backend cannot proxy PC at all (allowlist).
- **CDSE STAC metadata is reachable keyless, but its bytes are not**: assets are OIDC-protected and
  the proxy forwards no `Authorization`. Do not conflate "CDSE STAC search works" with "CDSE STAC COG
  assets work".
- **CDSE openEO results are account/credit-gated and mostly non-v1 formats**; only GTiff results are
  readable, with small whole-file results direct and windowed reads through the optional backend.
- **Backend allowlist is CDSE-only** (`*.dataspace.copernicus.eu`) and headers forwarded are only
  `Range`; it cannot proxy Earth Search, Planetary Computer, or arbitrary STAC hosts, and the catalog
  code does not accept endpoint URLs or auth headers.
- **Pagination dialects differ**: Earth Search uses `body.next` with `merge:false`; PC and CDSE STAC
  use a body `token`; openEO listing pagination was not verified. Repo's STAC cursor currently merges
  next bodies and defaults to Earth Search v1.
- **Range semantics**: v1 requires 206 and rejects 200; CDSE download and some buckets lack exposed
  `Content-Range`, and manually mapping Earth Search `s3://` buckets does not produce a CORS-readable
  COG. A CORS-closed or non-COG asset is not rescued by the proxy outside CDSE.
- **Earth Search v1 vs v2 and CDSE legacy STAC endpoint** are live/deprecated respectively; repo pins
  Earth Search v1 (`stac.ts:15`) and does not know CDSE STAC at all. Whether v1 remains available is
  unknown; v2 currently exposes only `sentinel-2-l2a` in probes.
- **No published Earth Search numeric rate limit** was found (free-to-use), and PC search limits are
  "shared resource" with 503/504 backoff; only CDSE publishes hard quota numbers (2000/min metadata,
  12/min openEO API, 10k credits/month) and the backend's own site limiter is 600/60 s per IP per
  location fixture, fail-open.
- **No product policy decided here**: #73 should choose keyless default reach (likely Earth Search
  search + its 3 https COG collections, optionally PC keyless with token caching, CDSE openEO via
  backend) and explicitly state that CDSE STAC bytes, Earth Search s3-only collections, non-COG
  formats, and arbitrary user endpoints are out of v1 unless a follow-up adds auth/allowlist/code
  support.

## Sources

Repo (all at `HEAD f0861fd`): `src/catalogue.ts:18-20`, `src/worker/runner/stac.ts:15-119,121-200`,
`src/worker/runner/range-source.ts`, `src/worker/runner/raster.ts:292-327,386-409,500-590`,
`src/worker/runner/ctx.ts:183`, `src/worker/runner/openeo.ts:20,26,107,129`, `server/backend.ts:18-30,
34-39,54-70,88-123`, `server/static.ts:7-12,29,42-84`, `package.json:34-48`,
`docs/ctx-api.md:70-93,144-152,160-170,233-245`, `docs/thin-backend.md:19-24,37-54,56-80,260-279,
283-284`, `docs/design/frontend-gis-prototype.md:37,117,119,224,245,264,269`,
`docs/adr/0007-openeo-backend-is-cdse.md:17`, `tests/catalogue.test.ts:41-45`,
`tests/star-chain.spec.ts:33-35`, `research/tech-facts-verification.md:15-16,70,73`.

External / live: probes 2026-12-24 against `earth-search.aws.element84.com/v1, /v2`,
`sentinel-cogs.s3.us-west-2.amazonaws.com`, `e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com`,
`copernicus-dem-30m.s3.amazonaws.com`, `usgs-landsat.s3.amazonaws.com`,
`sentinel-s1-l1c.s3.amazonaws.com`, `planetarycomputer.microsoft.com/api/{stac,sas}/v1/...`,
`sentinel2l2a01.blob.core.windows.net`, `stac.dataspace.copernicus.eu/v1`,
`catalogue.dataspace.copernicus.eu/stac`, `download.dataspace.copernicus.eu`,
`openeo.dataspace.copernicus.eu/openeo/1.2/...`.
Docs: `planetarycomputer.microsoft.com/docs/concepts/sas/` (via search snippet 2026-12-24),
`github.com/microsoft/PlanetaryComputer/discussions/246`,
`github.com/microsoft/PlanetaryComputer/issues/506`,
`documentation.dataspace.copernicus.eu/APIs/STAC.html`,
`documentation.dataspace.copernicus.eu/Quotas.html`,
`documentation.dataspace.copernicus.eu/APIs/openEO/credit_usage.html`,
`forum.dataspace.copernicus.eu/t/waf-rate-limit-exceeded-status-429/4857`,
`element84.com/earth-search/`, `element84.com/earth-search/examples/`.
