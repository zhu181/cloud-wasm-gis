# The default basemap is AMap imagery, and its datum offset is disclosed, not hidden

Status: **Accepted** (2026-12-10). Requirement: the app must open with a basemap that loads from mainland China (m03416).

**Context**

Every basemap candidate fails at least one of: no account, reachable from mainland China, WGS84 tiles.

| candidate | key needed | reachable from CN | datum | notes |
|---|---|---|---|---|
| Tianditu (天地图) | yes | yes | GCJ-02 | ruled out by the maintainer: "no tianditu key and dont use it" (m03422) |
| AMap (高德) raster | no | yes | GCJ-02 | `webst0{1..4}.is.autonavi.com/…?style=6`; referer checks exist but tile URLs are public |
| Tencent (腾讯) raster | no | yes | GCJ-02 | same datum problem, less stable unauthenticated endpoints |
| Esri World Imagery | no | usually | WGS84 | `server.arcgisonline.com/…/World_Imagery/…` |
| EOX Sentinel-2 cloudless | no | unknown | WGS84 | `tiles.maps.eox.at/…/s2cloudless-2020_3857/…` |
| OpenStreetMap | no | no (slow/blocked) | WGS84 | the previous default |

The variable we cannot control is datum. GCJ-02 offsets are a few hundred metres, which is larger than a Sentinel-2 pixel at 10 m — a GCJ-02 basemap makes our WGS84 layers *look* misregistered even when they are not. We cannot fix that by reprojecting a raster basemap: MapLibre positions raster tiles by the tile scheme, so the shift is baked into the pixels.

**Decision**

Ship all four no-key options in one style, as four hidden raster layers, and switch between them with a `visibility` flip — no style reload, so drawn boxes and overlays survive a switch.

The default is **AMap imagery**, because it is the only option that meets the stated requirement, and a UI that cannot load a basemap in the place it is used is not a UI. The offset is stated in the map toolbar whenever a GCJ-02 basemap is selected (`data-testid="basemap-warning"`: "GCJ-02 tiles: they sit a few hundred metres off WGS84 data."). The choice is remembered per browser in `localStorage`, and the WGS84 options are one click away for anyone measuring geometry rather than looking at imagery.

**Consequences**

- The map opens over Beijing rather than the Netherlands (the old sample centre): AMap only carries imagery inside China, so a default view elsewhere would show "此区域无卫星图" tiles behind a China-reachable basemap. Sentinel-2 coverage is dense there too, so the sample chain is unaffected.
- The default is knowingly misaligned with our own layers by a few hundred metres. That is a *presentation* offset: layer geometry stays WGS84 and every number in `ctx.raster`/`ctx.map` is unaffected, so no measurement is wrong — but a screenshot taken on the default is not a geodetic reference.
- `tests/basemaps.test.ts` asserts exactly one visible basemap, that it is the default, that no tile template carries a key, and that the AMap warning mentions GCJ-02. `tests/smoke.spec.ts` asserts the default, the warning, and persistence across a reload — so the disclosure cannot be quietly dropped.
- If a China-reachable WGS84 imagery source appears (Esri through a domestic CDN, or EOX if it proves reachable), changing `DEFAULT_BASEMAP` in `src/map/basemaps.ts` is the whole change.
- Attribution stays on the map (MapLibre's compact control) for all four sources; a commercial deployment would still need to check each provider's terms of service, which this ADR does not purport to settle.
