// #73: unreadable assets are never silent. A search result item whose raster
// cannot be fetched from the page still lists — marked with the reason — so
// the results panel can disable add-as-layer with a tooltip instead of
// dropping the scene or failing on click.

import { describe, expect, it } from "vite-plus/test";
import type { StacItem } from "../src/editor/ctx.d.ts";
import {
  defaultRasterAsset,
  layerReachability,
  resolveAssetHref,
  unreadableReason,
} from "../src/worker/runner/stac.ts";

const item = (assets: StacItem["assets"]): StacItem => ({
  type: "Feature",
  id: "S2B_33UUP_20240101_0_L2A",
  collection: "sentinel-2-l2a",
  bbox: [10, 49, 11, 50],
  geometry: null,
  properties: { datetime: "2024-01-01T00:00:00Z", processed_by: "stac" },
  assets,
});

describe("unreadableReason (#73)", () => {
  it("an https COG is readable", () => {
    expect(
      unreadableReason("https://e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com/a.tif"),
    ).toBeNull();
    expect(
      unreadableReason("https://x.test/a.tif?sig=1", "image/tiff; application=geotiff"),
    ).toBeNull();
  });

  it("a non-http scheme is unreadable, and says which", () => {
    expect(unreadableReason("s3://bucket/a.tif")).toContain("s3://");
    expect(unreadableReason("gs://bucket/a.tif")).toContain("gs://");
  });

  it("a non-raster format is unreadable, and says what v1 promises", () => {
    expect(unreadableReason("https://x.test/a.geojson", "application/geo+json")).toContain(
      "COG/GeoTIFF",
    );
    expect(unreadableReason("https://x.test/tiles.pmtiles")).toContain("COG/GeoTIFF");
  });
});

describe("layerReachability (#73)", () => {
  it("an item with a readable COG is addable", () => {
    expect(layerReachability(item({ visual: { href: "https://x.test/a.tif" } }))).toEqual({
      readable: true,
    });
  });

  it("an s3-only item lists but cannot become a layer", () => {
    const verdict = layerReachability(item({ data: { href: "s3://bucket/a.tif" } }));
    expect(verdict.readable).toBe(false);
    expect(!verdict.readable && verdict.reason).toContain("s3://");
  });

  it("an item with no raster at all lists but cannot become a layer", () => {
    const verdict = layerReachability(
      item({ data: { href: "https://x.test/a.geojson", type: "application/geo+json" } }),
    );
    expect(verdict.readable).toBe(false);
    expect(!verdict.readable && verdict.reason).toContain("no COG/GeoTIFF asset");
  });
});

describe("resolveAssetHref (#73)", () => {
  it("passes an https href through", () => {
    expect(resolveAssetHref(item({ visual: { href: "https://x.test/a.tif" } }), "visual")).toBe(
      "https://x.test/a.tif",
    );
  });

  it("a missing asset is still NOT_FOUND", () => {
    expect(() => resolveAssetHref(item({}), "visual")).toThrow(/asset "visual" not found/);
  });

  it("an s3 href is INVALID_INPUT naming the scheme, not a transport error", () => {
    expect(() => resolveAssetHref(item({ data: { href: "s3://b/a.tif" } }), "data")).toThrow(
      /s3:\/\/ scheme/,
    );
    try {
      resolveAssetHref(item({ data: { href: "s3://b/a.tif" } }), "data");
    } catch (e) {
      expect((e as { code?: string }).code).toBe("INVALID_INPUT");
      // The hint keeps the supported path in reach.
      expect((e as { hint?: string }).hint).toContain("https");
    }
  });
});

describe("defaultRasterAsset (#73)", () => {
  it("prefers visual, then any geotiff", () => {
    expect(
      defaultRasterAsset(item({ visual: { href: "s3://b/v.tif" }, data: { href: "x" } })),
    ).toBe("visual");
    expect(
      defaultRasterAsset(
        item({ thumb: { href: "https://x/t.png" }, red: { href: "https://x/r.tif" } }),
      ),
    ).toBe("red");
    expect(defaultRasterAsset(item({ thumb: { href: "https://x/t.png" } }))).toBeUndefined();
  });
});
