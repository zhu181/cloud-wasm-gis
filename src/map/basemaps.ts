// Basemaps. The requirement is a basemap that loads from mainland China
// without an account, so the candidates are judged on two axes only: reachable
// without a key, and — where possible — WGS84 tiles.
//
// AMap's raster endpoints are the one option known to be reachable without a
// key, and they are GCJ-02: features sit a few hundred metres from where WGS84
// data (Sentinel-2 footprints, our layers) puts them. That offset is stated in
// the UI rather than hidden, and the WGS84 options are one click away. See
// docs/adr/0013-basemap.md.

export type BasemapId = "amap" | "esri" | "eox" | "osm";

export interface Basemap {
  id: BasemapId;
  label: string;
  tiles: string[];
  tileSize: number;
  attribution: string;
  /** Shown under the switcher when the tiles are not WGS84. */
  warning?: string;
}

export const BASEMAPS: readonly Basemap[] = [
  {
    id: "amap",
    label: "AMap imagery",
    tiles: [1, 2, 3, 4].map(
      (n) => `https://webst0${n}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}`,
    ),
    tileSize: 256,
    attribution: "© AutoNavi (AMap)",
    warning: "GCJ-02 tiles: they sit a few hundred metres off WGS84 data.",
  },
  {
    id: "esri",
    label: "Esri World Imagery",
    tiles: [
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    ],
    tileSize: 256,
    attribution: "© Esri, Maxar, Earthstar Geographics",
  },
  {
    id: "eox",
    label: "Sentinel-2 cloudless",
    tiles: ["https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg"],
    tileSize: 256,
    attribution: "© EOX Sentinel-2 cloudless",
  },
  {
    id: "osm",
    label: "OpenStreetMap",
    tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
    tileSize: 256,
    attribution: "© OpenStreetMap contributors",
  },
];

export const DEFAULT_BASEMAP: BasemapId = "amap";

export function basemapById(id: BasemapId): Basemap {
  return BASEMAPS.find((basemap) => basemap.id === id) ?? BASEMAPS[0];
}

/** One style holding every basemap as a hidden raster layer; switching is a
 *  layout flip, so no style reload wipes the user's overlays. */
export function basemapStyle(): object {
  return {
    version: 8,
    sources: Object.fromEntries(
      BASEMAPS.map((basemap) => [
        basemap.id,
        {
          type: "raster",
          tiles: basemap.tiles,
          tileSize: basemap.tileSize,
          attribution: basemap.attribution,
        },
      ]),
    ),
    layers: BASEMAPS.map((basemap) => ({
      id: basemap.id,
      type: "raster",
      source: basemap.id,
      layout: { visibility: basemap.id === DEFAULT_BASEMAP ? "visible" : "none" },
    })),
  };
}
