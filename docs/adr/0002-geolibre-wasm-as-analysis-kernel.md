# geolibre-wasm as the analysis kernel, exposed as a first-class library plus thin `ctx` wrappers

Analysis runs as pure WASM in the browser, sourced from `geolibre-wasm` rather than from the full GeoLibre application, which the user explicitly ruled out along with any sidecar. The library API stays a first-class citizen under `ctx` (pixel-level control), with a small number of convenience wrappers (`ctx.raster`, `ctx.vector`, `ctx.run`) on top.

**Consequences**

Users orchestrate in JS/TS instead of compiling their own Rust -> WASM tools, and the ~4GiB single-threaded memory ceiling becomes an accepted hard limit that large imagery must route around (tiling, or openEO).
