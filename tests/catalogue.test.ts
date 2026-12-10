import { describe, expect, it } from "vite-plus/test";
import {
  OPENEO_COLLECTIONS,
  EARTH_SEARCH_COLLECTIONS,
  collectionsUrl,
  filterCollections,
  parseCollections,
} from "../src/catalogue.ts";

const payload = {
  collections: [
    { id: "sentinel-2-l2a", title: "Sentinel-2 L2A", description: "optical, 10 m" },
    { id: "landsat-c2-l2", title: "Landsat C2 L2", description: "optical, 30 m" },
    { id: "sentinel-2-l2a", title: "duplicate id", description: "ignored" },
    { id: "no-title", description: "" },
    { title: "no id at all" },
  ],
};

describe("catalogue listings", () => {
  it("keeps one entry per id, sorted, and falls back to the id as title", () => {
    const list = parseCollections(payload);
    expect(list.map((c) => c.id)).toEqual(["landsat-c2-l2", "no-title", "sentinel-2-l2a"]);
    expect(list.find((c) => c.id === "no-title")?.title).toBe("no-title");
  });

  it("returns nothing for a body that is not a collection list", () => {
    expect(parseCollections(null)).toEqual([]);
    expect(parseCollections({ message: "nope" })).toEqual([]);
    expect(parseCollections({ collections: "not an array" })).toEqual([]);
  });

  it("filters on id, title and description, case-insensitively", () => {
    const list = parseCollections(payload);
    expect(filterCollections(list, "LANDSAT").map((c) => c.id)).toEqual(["landsat-c2-l2"]);
    expect(filterCollections(list, "30 m").map((c) => c.id)).toEqual(["landsat-c2-l2"]);
    expect(filterCollections(list, "  ")).toHaveLength(3);
    expect(filterCollections(list, "nothing-matches")).toEqual([]);
  });

  it("points at the catalogues the worker uses", () => {
    expect(collectionsUrl("stac")).toBe(EARTH_SEARCH_COLLECTIONS);
    expect(collectionsUrl("openeo")).toBe(OPENEO_COLLECTIONS);
    expect(EARTH_SEARCH_COLLECTIONS).toContain("earth-search");
    expect(OPENEO_COLLECTIONS).toContain("openeo.dataspace.copernicus.eu");
  });
});
