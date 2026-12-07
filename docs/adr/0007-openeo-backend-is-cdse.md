# The cloud chain targets Copernicus Data Space Ecosystem (CDSE)

The openEO chain needs one backend, not a compatibility layer: collection ids, band names, auth clients, and result formats differ across backends, and the prototype's job is to prove the chain rather than to abstract over providers. CDSE was chosen for a free account, a CORS-enabled openEO endpoint, Sentinel-2 L2A, and GTiff/COG results.

**Considered options**

- **openEO Platform (`openeo.cloud`)**: largest catalogue, heavier registration and more quirks.
- **Terrascope**: capable, but narrower access story for a public demo.

**Consequences**

The connector is written against CDSE's OAuth client and collection ids; supporting a second backend is a separate effort, and result formats are treated as GTiff first.

Two constraints were verified against the live backend (`research/cdse-openeo-static-origin.md`) and are consequences of this choice rather than of our design:

- **The OAuth redirect URI is a strict whitelist with no dynamic client registration.** The authorize endpoint rejects an unregistered `redirect_uri` outright, and CDSE's dashboard exposes web origins but no documented redirect-URI field. A registered SPA client accepting `https://zhu181.github.io/cloud-wasm-gis` is therefore a prerequisite, not a formality.
- **Result assets are not CORS-readable.** `getResultsAsStac()` returns presigned `s3.waw3-1.openeo.v1.dataspace.copernicus.eu` URLs that send no `Access-Control-*` headers, so the browser can list a result but not fetch its GeoTIFF. Raster bytes need the backend's `items11/{user_base64}/{secure_key}` route on the CORS-open API host, or the milestone shows metadata only. The API host itself is fully CORS-open (`Access-Control-Allow-Origin: *`), so job creation, polling, and result listing are unaffected.
