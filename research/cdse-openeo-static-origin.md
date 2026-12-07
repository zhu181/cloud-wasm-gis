# CDSE openEO from a purely static origin (GitHub Pages)

Scope: can `https://zhu181.github.io/cloud-wasm-gis/` (no backend, no COOP/COEP, no secrets)
call the Copernicus Data Space Ecosystem openEO backend with `@openeo/js-client@2.12.0` +
OAuth2 PKCE, submit a Sentinel-2 L2A batch job, poll it, read the result STAC Item and the
signed asset URL?

## Verdict

**Feasible — with two hard caveats.**

Everything up to and including `getResultsAsStac()` is possible from a static origin: the
openEO API sends `Access-Control-Allow-Origin: *`, the Keycloak token/device endpoints echo
the GitHub Pages origin, and the client library bundles cleanly under Vite.

Biggest single risk: **the OAuth redirect URI is strictly whitelisted and is not shown in
CDSE's client-registration UI.** `https://identity.dataspace.copernicus.eu/.../auth` rejects
an unregistered `redirect_uri` outright (`Invalid parameter: redirect_uri`), the issuer
publishes no dynamic client registration, and CDSE's Dashboard only lets a "web app" client
list **web origins** (plus "allow all domains") — no redirect-URI field is documented or
visible in the dashboard's own client-creation payload. Whether a registered SPA client
actually accepts `https://zhu181.github.io/cloud-wasm-gis` as redirect URI is unverified and
must be tested with a real account before building the flow around it.

Second caveat: **the signed result URLs point at S3 with no CORS.** The STAC asset `href` is a
presigned `s3.waw3-1.openeo.v1.dataspace.copernicus.eu` URL; that host answers preflights with
a 404 and no `Access-Control-*` headers, so the browser can list assets but cannot fetch the
GeoTIFF bytes from them. Raster bytes need another route (proxy, or the API-host
`/jobs/{id}/results/items11/{user_base64}/{secure_key}/...` path).

## Client facts

Package `@openeo/js-client@2.12.0` (Apache-2.0), verified by `npm pack`:

- `package.json`: `"main": "src/openeo.js"`, `"types": "openeo.d.ts"`, **no `module`, no
  `exports`** — CommonJS only. Runtime deps: `axios`, `oidc-client@1.11.5`,
  `@openeo/js-commons`, `@radiantearth/stac-migrate`, `regexp.escape`.
- `src/openeo.js` is CJS and ends with
  `module.exports = { AbortController, AuthProvider, BasicProvider, Capabilities, Connection, FileTypes, Job, Logs, OidcProvider, OpenEO, Service, UserFile, UserProcess, Builder, BuilderNode, Parameter, Formula }`.
- `openeo.min.js` is a webpack **UMD** bundle whose externals are `axios` and a **global
  `Oidc`** (`module.exports=t(require("axios"),require("Oidc"))`); it needs script-tag globals.
- `src/env.js` picks `./browser` in a browser and injects `Environment.axios`; the `./node`
  branch is what Vite warns about (externalized `fs`/`url`/`path`/`stream`).
- Import form that actually works with Vite (7.3.8, tested both dev and `vite build`):
  `import { OpenEO, OidcProvider } from '@openeo/js-client';` — Vite's CJS interop resolves the
  named exports (`const OpenEO = __vite__cjsImport0__openeo_jsClient["OpenEO"];`). Build
  succeeds (453 kB / 132 kB gzip) with only "externalized for browser compatibility" warnings.
  Optionally add `optimizeDeps: { include: ['@openeo/js-client'] }` to pre-bundle in dev.
  Do **not** import `openeo.min.js` under Vite: it is UMD and expects `window.Oidc`.
PKCE provider — `OidcProvider` (`src/oidcprovider.js`), backed by `oidc-client@1.11.5`:

```js
class OidcProvider extends AuthProvider {
  constructor(connection, options)   // {id, title, issuer, scopes, default_clients}
  static async signinCallback(provider = null, options = {})
  async login(options = {}, requestRefreshToken = false)  // signinPopup() or signinRedirect()
  async resume(options = {}) | async logout()
  setGrant(grant) | setClientId(id) | setClientSecret(secret) | getResponseType()
}
```

- `setGrant(grant)` accepts `'code' | 'implicit' | 'client_credentials'`; `getResponseType()`
  returns `'code'` for the code grant. `setClientSecret()` must stay unused for a public client.
- PKCE is implicit: `oidc-client` adds `code_verifier` + `code_challenge_method=S256` whenever
  `response_type` contains `code`. There is no separate PKCE flag.
- Redirect URI comes from one static, computed at module load:
  `OidcProvider.redirectUrl = Environment.getUrl().split('#')[0].split('?')[0].replace(/\/$/, '')`
  → for this site `https://zhu181.github.io/cloud-wasm-gis` (no trailing slash, no query).
  The upstream usage example sets `OidcProvider.redirectUri` — that property does not exist;
  only `redirectUrl` is read. Set `OidcProvider.redirectUrl` if you need to override.
- State/verifier storage: `oidc-client` default `userStore` is `sessionStorage`
  (`WebStorageStateStore({ store: sessionStorage })`), so the login must finish in the same tab.
- Public client with no secret, explicit form:
  ```js
  const con = await OpenEO.connect('https://openeo.dataspace.copernicus.eu');
  const [provider] = await con.listAuthProviders();   // authenticateOidc() is deprecated
  provider.setGrant('code');
  provider.setClientId('<registered SPA client id>');
  await provider.login();                             // redirects away
  // after the redirect back (state.code in the URL), same client id again:
  const [p2] = await con.listAuthProviders();
  p2.setClientId('<same id>');
  await OidcProvider.signinCallback(p2);               // code+verifier -> tokens
  ```
- `detectDefaultClient()` only auto-selects a `default_clients` entry whose `redirect_urls`
  have an entry that `OidcProvider.redirectUrl.startsWith(...)`. CDSE's list is fixed
  (`https://openeo.dataspace.copernicus.eu/`, `https://openeo.creo.vito.be/`,
  `https://editor.openeo.org/`, `http://localhost:1410/`), so it **never** matches GitHub Pages:
  always call `setClientId()` yourself.
- Escape hatch for a manually obtained token: `con.setAuthToken('oidc', providerId, accessToken)`.

## CDSE facts

- Backend: `https://openeo.dataspace.copernicus.eu` (avoid `https://openeofed.dataspace.copernicus.eu`,
  the federation, which may route to partner backends). `.well-known/openeo` offers 1.0.0/1.1.0/1.2.0;
  library default lands on `https://openeo.dataspace.copernicus.eu/openeo/1.2/`
  (api_version `1.2.0`, backend openEO `0.56.0a2`, conformance `stacspec collections 1.0.0`, billing in `credits`).
- Auth provider `id: "CDSE"`, issuer `https://identity.dataspace.copernicus.eu/auth/realms/CDSE`,
  scopes `["openid","email"]`. Default client
  `sh-b1c3a958-52d4-40fe-a333-153595d1c71e` supports
  `["code", "urn:ietf:params:oauth:grant-type:device_code+pkce", "refresh_token"]`.
- Public/PKCE support: yes. `code_challenge_methods_supported: ["plain","S256"]`, and the token
  endpoint accepted a secret-less `grant_type=authorization_code` + `code_verifier` request
  (only complained the code was bogus). Note `token_endpoint_auth_methods_supported` lists only
  secret-bearing methods — `none` is not advertised, so a plain public client is not formally
  declared; empirically it works.
- Redirect URI form: strict whitelist. An unregistered URI returns HTTP 400 with
  `Invalid parameter: redirect_uri`. No dynamic client registration
  (`/clients-registrations/openid-connect` → 404).
- Web-origin allow-list is enforced for SPA clients: device-auth with the openEO default client
  and `Origin: https://zhu181.github.io` → 403 `{"error":"Invalid origin"}`.
- Device code + PKCE exists but is **not implemented by the JS client** (`grants` = code,
  implicit, client_credentials). It is also disabled for `cdse-public`
  (`unauthorized_client`), and requires `code_challenge_method` when used.
- Token lifetime: not documented. CDSE docs only say refresh tokens are "long-lived (order of
  weeks or months)". Access-token lifetime has to be measured from the `exp` claim on first
  login; assume it is short (minutes, Keycloak default realm setting) and rely on
  `oidc-client` silent/refresh handling (`refresh_token` grant is enabled on the client).
- Free tier: a Copernicus General account gets **10,000 free openEO credits per month**
  (reset on the 1st); batch jobs cost a fixed **2 credits** startup/storage plus processing,
  sync requests 7 credits fixed. Concurrency: 2 batch jobs, 2 sync requests. A fresh account
  can submit a small job immediately (no waitlist, no test approval).

## CORS evidence

Backend (`Origin: https://zhu181.github.io`):

```
OPTIONS https://openeo.dataspace.copernicus.eu/openeo/1.2/jobs
  (ACRM POST, ACRH authorization,content-type)
HTTP/1.1 204 No Content
Access-Control-Allow-Headers: authorization, content-type
Access-Control-Allow-Methods: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT
Access-Control-Allow-Origin: *
Access-Control-Expose-Headers: Accept-Ranges, Content-Encoding, Content-Range, Link, Location, OpenEO-Costs, OpenEO-Identifier

GET /openeo/1.2/jobs/<zero-uuid>/results
HTTP/1.1 401 Unauthorized
Access-Control-Allow-Origin: *
Access-Control-Expose-Headers: Accept-Ranges, Content-Encoding, Content-Range, Link, Location, OpenEO-Costs, OpenEO-Identifier

GET /.well-known/openeo -> 200 ; GET /openeo/1.2/ -> 200   (both Access-Control-Allow-Origin: *)
```

Identity / token endpoint (`Origin: https://zhu181.github.io`):

```
OPTIONS https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token
HTTP/1.1 200 OK
access-control-allow-origin: https://zhu181.github.io
access-control-allow-methods: POST, OPTIONS
access-control-allow-credentials: true
access-control-allow-headers: Origin, Accept, X-Requested-With, Access-Control-Request-Method, Access-Control-Request-Headers, DPoP, Content-Type, Authorization
access-control-max-age: 3600

POST .../openid-connect/token  (grant_type=authorization_code, no secret, bogus code)
HTTP/1.1 400 Bad Request
access-control-allow-origin: https://zhu181.github.io
{"error":"invalid_grant","error_description":"Code not valid"}

OPTIONS .../openid-connect/auth/device   -> 200, same echoed allow-origin, methods: POST, OPTIONS
```

Asset host (`Origin: https://zhu181.github.io`) — **blocked**:

```
OPTIONS https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/openeo-data-prod-waw4-1/batch_jobs/x/y.tif
HTTP/1.1 404 Not Found
Content-Type: text/plain; charset=utf-8
404 page not found
<Error><Code>AuthorizationHeaderMalformed</Code>...

GET https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/openeo-data-prod-waw4-1/
HTTP/1.1 400 Bad Request   (no Access-Control-* headers at all)
```

## Result shape

`Job.getResultsAsStac()` exists in 2.12.0 (`src/job.js`, `openeo.d.ts:1173`):
`getResultsAsStac(): Promise<Record<string, any>>;` — it does `GET /jobs/{job_id}/results`,
runs `StacMigrate.stac()` over the body, forces `data.assets = {}` when absent, and surfaces the
`OpenEO-Costs` response header as `properties.costs` (Feature) or `costs` (Collection).

Observed CDSE shape for a Sentinel-2 L2A batch job (`save_result` → GeoTIFF) is a **STAC Item /
Collection whose assets are one GeoTIFF per acquisition date**, each a presigned S3 URL:

```json
{"assets": {
  "openEO_2022-05-08Z.tif": {
    "eo:bands": [{"name": "B04"}, {"name": "B03"}, {"name": "B02"}],
    "href": "https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/openeo-data-prod-waw4-1/batch_jobs/j-26071513265043a088e327015159226b/openEO_2022-05-08Z.tif?X-Proxy-Head-As-Get=true&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=...&X-Amz-Signature=..."
  }, "openEO_2022-05-15Z.tif": { ... } }}
```

Asset keys are `openEO_<YYYY-MM-DD>Z.tif` (one per timestamp), links include
`https://openeo.dataspace.copernicus.eu/openeo/1.2/jobs/j-.../results`. Expiry is not fixed by
the spec — "the back-end MAY indicate an expiration time by setting the `expires` property";
presigned URLs instead carry `X-Amz-Date`/`X-Amz-Expires`, so parse those for a deadline; expired
links may return `ResultLinkExpired`. Consequence: call `getResultsAsStac()` right before use,
never cache hrefs across sessions, and expect a re-request (same job, no recompute) to mint
fresh URLs.

## What the user must do by hand

1. Create a free CDSE account (Copernicus Data Space Ecosystem portal) and accept the general
   terms — openEO credits (10k/month) only exist for a real account.
2. In the Sentinel Hub Dashboard (`https://shapps.dataspace.copernicus.eu/dashboard/`) go to
   **User Settings → OAuth clients → Create**, pick the **web/SPA** variant, and set
   `https://zhu181.github.io` (and `http://localhost:5173` for dev) as allowed web origin.
   Copy the client id; there is no secret to copy for a public client. Max 10 active clients.
3. **Verify the redirect URI works before writing app code**: open
   `https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/auth?client_id=<id>&response_type=code&scope=openid&redirect_uri=https%3A%2F%2Fzhu181.github.io%2Fcloud-wasm-gis&code_challenge=<43-char>&code_challenge_method=S256`
   and confirm you get the login page rather than `Invalid parameter: redirect_uri`.
   If it is rejected, the fallback is the device-code flow (needs a client whose origin is
   allowed; the JS client does not implement it, so hand-roll `auth/device` + token polling
   and inject the token with `con.setAuthToken(...)`), or a small proxy.
4. Decide how raster bytes reach the browser. Presigned S3 URLs are not CORS-enabled: either
   fetch through the backend's `items11/{user_base64}/{secure_key}/...` path on the API host
   (CORS `*`), or accept that pixels cannot be read cross-origin and only show metadata.
5. Keep the client id in the app source (it is public); never store a refresh token in
   `localStorage` on a static origin without thinking about XSS.

## Unknowns

- Whether the Dashboard's SPA client registration produces a redirect-URI whitelist that
  includes `https://zhu181.github.io/cloud-wasm-gis` (only `allowedWebOrigins` and
  `supportedFlows` are visible in its client payload). Unverifiable without an account.
- Access-token lifetime (not documented anywhere; measure `exp` from the first token).
- Whether `refresh_token` works without `offline_access`, and whether `oidc-client`'s silent
  renew survives in a backend-less SPA.
- Exact `expires` behaviour on CDSE result links: `X-Amz-Expires` value was not observed
  (credential/signature redacted in the captured sample).
- Whether the `items11` secure-key asset path serves the same bytes with CORS and long enough
  validity for a COG read.
