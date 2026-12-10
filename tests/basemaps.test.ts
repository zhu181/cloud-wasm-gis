import { describe, expect, it } from "vite-plus/test";
import { BASEMAPS, DEFAULT_BASEMAP, basemapById, basemapStyle } from "../src/map/basemaps.ts";

interface StyleLike {
  sources: Record<string, { tiles: string[]; attribution?: string }>;
  layers: { id: string; source: string; layout: { visibility: string } }[];
}

describe("basemap style", () => {
  it("carries every basemap as a source and a layer", () => {
    const style = basemapStyle() as StyleLike;
    expect(Object.keys(style.sources)).toEqual(BASEMAPS.map((basemap) => basemap.id));
    expect(style.layers.map((layer) => layer.id)).toEqual(BASEMAPS.map((basemap) => basemap.id));
    for (const layer of style.layers) expect(layer.source).toBe(layer.id);
  });

  it("shows exactly one basemap, the default one", () => {
    const style = basemapStyle() as StyleLike;
    const visible = style.layers.filter((layer) => layer.layout.visibility === "visible");
    expect(visible.map((layer) => layer.id)).toEqual([DEFAULT_BASEMAP]);
  });

  it("needs no key in any tile template", () => {
    for (const basemap of BASEMAPS) {
      for (const template of basemap.tiles) {
        expect(template).not.toMatch(/key=|api_key|apikey|token=/i);
      }
    }
  });

  it("says out loud that AMap tiles are not WGS84", () => {
    expect(basemapById("amap").warning).toMatch(/GCJ-02/);
    expect(basemapById("osm").warning).toBeUndefined();
  });
});
