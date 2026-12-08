# The cloud chain targets Copernicus Data Space Ecosystem (CDSE)

The openEO chain needs one backend, not a compatibility layer: collection ids, band names, auth clients, and result formats differ across backends, and the prototype's job is to prove the chain rather than to abstract over providers. CDSE was chosen for a free account, a CORS-enabled openEO endpoint, Sentinel-2 L2A, and GTiff/COG results.

**Considered options**

- **openEO Platform (`openeo.cloud`)**: largest catalogue, heavier registration and more quirks.
- **Terrascope**: capable, but narrower access story for a public demo.

**Consequences**

The connector is written against CDSE's OAuth client and collection ids; supporting a second backend is a separate effort, and result formats are treated as GTiff first.

Two constraints were verified against the live backend (`research/cdse-openeo-static-origin.md`) and are consequences of this choice rather than of our design:

- **The OAuth redirect URI is a strict whitelist with no dynamic client registration.** The authorize endpoint rejects an unregistered `redirect_uri` outright, and CDSE's dashboard exposes web origins but no documented redirect-URI field. A registered SPA client accepting `https://zhu181.github.io/cloud-wasm-gis` is therefore a prerequisite, not a formality.
- **Result assets: plain GETs are CORS-readable; Range preflights are not (updated 2026-12-08, #14).** `getResultsAsStac()` returns presigned `s3.waw3-1.openeo.v1.dataspace.copernicus.eu` URLs. A plain GET with a browser `Origin` answers `200` + `Access-Control-Allow-Origin: *` (whole-file download works); a `Range`-carrying fetch is still blocked because the `OPTIONS` preflight answers `404` with no `Access-Control-*` headers. The API host's `items11/{user_base64}/{secure_key}` routes serve STAC **Items** (metadata) only — `CredentialsInvalid` on the canonical byte route — so windowed result reads go through the optional backend's `/api/fetch` proxy (proven `206` end-to-end, `research/cdse-result-bytes.md`). Whole-file download plus local decode covers small results without any backend. The API host itself is fully CORS-open (`Access-Control-Allow-Origin: *`), so job creation, polling, and result listing are unaffected.
