# Cloud compute is the browser: the openEO chain is dropped

Status: **Accepted, supersedes the openEO half of ADR-0007.**

The prototype promises a static page with no backend and no key. ADR-0007 chose CDSE for the openEO chain and noted two of its constraints as consequences. Probing those constraints on 2026-12-07 turned the constraints into a wall, so the chain is dropped rather than built against a platform a browser-only app cannot reach.

**What was probed**

- A CDSE OAuth client registered with the **SPA (allow all origins)** option does start answering the authorize endpoint as a public client — the error moves from `invalid_request` to `Invalid parameter: redirect_uri`, so the `authorization_code` grant is present after all.
- It still has **no registered redirect URI, and the Dashboard form has no field to add one**. Its only knobs are a name, an expiry, and an SPA switch whose effect is a CORS web-origin list (`…/SentinelHub/Overview/Authentication.html`, "Registering OAuth client").
- The device grant is refused: `{"error":"unauthorized_client"}` from `/protocol/openid-connect/auth/device`.
- Client credentials is not an escape: `…/openEO/authentication/client_credentials.html` says service accounts are experimental, identify an OAuth client rather than a user, and hold **separate credit balances**. Their client secret also cannot ship in a public bundle — that is a downloadable credential that spends the account.
- Competing backends are either unreachable from here (`openeo.eodc.eu`, `openeo.cloud` → connect timeout), redirect-only (`openeo.vito.be` → 301, `openeo.eurac.edu` → 302), or gone (`openeo.creo.vito.be` → NXDOMAIN) — and every one of them demands the same user OAuth with a redirect URI we cannot register.

**Decision**

M3 is no longer an openEO job. It becomes **streamed compute in the browser**: `CogStream` windowed range reads against the CORS-open Element84 S3 assets that M1 already uses, the same `ctx.run` script path, no account, no token, no redirect.

**Considered and rejected**

- **Sentinel Hub Processing API on CDSE**: same client-credentials secret problem, and the same dashboard.
- **Google Earth Engine**: no anonymous browser auth; needs a cloud project and typically a service account, i.e. a backend.
- **Microsoft Planetary Computer**: compute is JupyterHub; assets need short-lived SAS, and Files-plan SAS is not CORS-readable.
- **Keeping openEO as "metadata only"**: a milestone that lists jobs but cannot fetch a raster is not the chain the design set out to prove.

**Consequences**

- `ctx.openeo` is cut from the pin; `ctx` v1 has no cloud namespace, so `properties.processed_by` loses the `"openeo"` value.
- M3's acceptance criterion is rewritten around streamed reads, not around a job state machine.
- Issue #14 (how result bytes reach the browser) is moot and closed; #7 (register a redirect-capable client) is closed as blocked by the platform.
- The "cloud analysis" branch of the design document stays in the record as the rejected option, with this ADR named where it appears.
- If a backend later exposes redirect-URI registration or dynamic client registration, reviving the chain is a new ADR, not a change to this one.
