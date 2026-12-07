# MapLibre GL JS as the map engine

The prototype's main line is "STAC -> COG analysis -> render", so the map engine must do STAC search/catalogue interaction, COG rendering, and vector rendering with no backend. We chose MapLibre GL JS with `maplibre-gl-components`, because it is the only option whose whole chain works out of the box and it shares an ecosystem with the WASM analysis library.

**Considered options**

- **OpenLayers + `ol-stac`**: deepest native COG support, but STAC search has to be hand-written.
- **Cesium**: strongest for real 3D, but STAC search is an explicit non-support, so the main line would have to be built from scratch.

**Consequences**

Zarr / PMTiles / 3D stay extension points rather than first-version features; basemaps are limited to key-free sources (OSM, OpenFreeMap).
