# The COG render pipeline is owned, not inferred

Status: **Accepted.** (2026-12-29). Issue #93.

deck.gl's `COGLayer` draws COG tiles through a pipeline inferred from the sample format
(`render-pipeline.js` in `@developmentseed/deck.gl-geotiff`). That inference only handles unsigned
integers: it draws raw unorm values, so a uint8 SCL-class COG (values 0–11) paints ≈ black and a
uint16 reflectance washes out, and for anything else it throws `Inferring render pipeline for
non-unsigned integers`, which the layer swallows — so the worker's default f64 COGs (windowed loads,
`writeCOG`, `raster_calculator`) drew nothing at all. The replacement is one pipeline per opened COG
source, in `src/map/cog-pipeline.ts`, passed to the `COGLayer` as user `getTileData` / `renderTile` /
`onTileUnload` props.

## Decision

1. **Upload is format-aware, not value-aware.** Unsigned 8/16-bit samples upload as normalized
   textures (`r8unorm`…, `r16unorm` with the device lacking norm16 → `r32float` ÷ 65535); every
   other sample format converts to `Float32Array` and uploads raw as `r32float`, because a
   `sampler2D` cannot read sint/uint textures. 3-sample sources expand to 4 channels preserving
   float precision (the stock helper truncates), and band-separate tiles are converted to
   pixel-interleaved first.
2. **The shader chain is explicit.** Texture → alpha (`GrayAlpha` before `BlackIsZero` when the
   second band is alpha, `Opaque` for 4-band non-alpha RGB) → nodata (`FilterNoDataVal` comparing raw
   values — unorm ranges ÷ 2^bits−1, NaN for a float source with no nodata tag) → `LinearRescale`
   from the explicit `{min, max}`, else the file's stored band-1 statistics (#94), else no module
   (identity) → GDAL mask as a
   nearest-filtered `r8unorm` texture → photometric conversion (`WhiteIsZero` for MinIsWhite,
   `BlackIsZero`, palette/CMYK where the source calls for it). Linear sampler when the format is
   filterable, nearest otherwise (palette, or a 32-bit float device without `float32-filterable`).
3. **`addLayer` threads `{min, max, nodata}`.** `ctx.map.addLayer(name, cogBytes, { min, max, nodata })`
   passes them through the layer payload → registry layer → deck layer (the PNG branch already
   honored them); omitting them stretches from the file's stored GDALMetadata band statistics
   (band 1 `STATISTICS_MINIMUM`/`STATISTICS_MAXIMUM`), falling back to identity when the file
   stores none, with the file's own nodata tag.
4. **The pipeline owns its textures.** With user `getTileData`/`renderTile`, deck.gl no longer
   destroys tile textures, so `onTileUnload` destroys the texture and mask the pipeline created.
   A shared `window.__cogTextureStats` counter lets e2e watch `created` against `destroyed`.

## Why not fix the inference

Inference is a private function in a dependency's `dist` with no seam for explicit stretch or nodata
from the app, and the format branches (palette, CMYK, Lab, YCbCr) are exactly what a custom pipeline
must still reproduce — it does, by reusing the same `@developmentseed/deck.gl-raster/gpu-modules`
and copying `render-pipeline.js`'s module order rather than inventing one. Taking the pipeline into
the app is what makes an explicit stretch, a nodata filter and a texture lifecycle assertable.

## Consequences

- The app carries its own copy of the module-order logic and the per-tile upload; an upstream
  change to deck.gl's raster module names or the COG tag shape has to be mirrored here.
- `writeCOG`'s f64 default is drawable again, so no dtype quantisation is needed to put a float
  window on the map — the docs' "unsigned integers only" notes are gone.
- Stretch precedence (#94): explicit opts → stored band-1 statistics → identity. The stats are read
  at pipeline-build time from the opened source's `storedStats` (GDALMetadata tag 42112, parsed by
  `@developmentseed/geotiff`); a file without them keeps the identity ramp.
