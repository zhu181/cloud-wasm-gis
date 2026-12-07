# The cloud chain targets Copernicus Data Space Ecosystem (CDSE)

The openEO chain needs one backend, not a compatibility layer: collection ids, band names, auth clients, and result formats differ across backends, and the prototype's job is to prove the chain rather than to abstract over providers. CDSE was chosen for a free account, a CORS-enabled openEO endpoint, Sentinel-2 L2A, and GTiff/COG results.

**Considered options**

- **openEO Platform (`openeo.cloud`)**: largest catalogue, heavier registration and more quirks.
- **Terrascope**: capable, but narrower access story for a public demo.

**Consequences**

The connector is written against CDSE's OAuth client and collection ids; supporting a second backend is a separate effort, and result formats are treated as GTiff first.
