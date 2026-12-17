// Artifacts (ADR-0019, issue #36): the naming rules, the per-Run registry, and
// the two STAC containers. Pure node tests — the browser half (real downloads,
// URL revocation) lives in tests/artifacts.spec.ts.

import { describe, expect, test } from "vite-plus/test";
import {
  ArtifactRegistry,
  artifactFileName,
  formatBytes,
  sanitiseArtifactName,
} from "../src/map/artifacts.ts";
import type { CogLayer, PngLayer } from "../src/map/layers.ts";
import type { StacItem } from "../src/worker/protocol.ts";

const RUN = "a1b2c3d4-0000-4000-8000-000000000000";

function item(id = "local://run/ndvi"): StacItem {
  return {
    type: "Feature",
    id,
    collection: "local",
    bbox: [-1, -1, 1, 1],
    geometry: { type: "Polygon", coordinates: [] },
    properties: { datetime: "2026-01-01T00:00:00Z", processed_by: "local" },
    assets: { data: { href: "local://run/ndvi.png" } },
  } as StacItem;
}

function pngLayer(overrides: Partial<PngLayer> = {}): PngLayer {
  return {
    kind: "png",
    requestId: "req-1",
    id: "layer-1",
    name: "NDVI",
    provenance: "local",
    opacity: 1,
    visible: true,
    runId: RUN,
    url: "blob:png",
    bbox: [-1, -1, 1, 1],
    bytes: new Uint8Array([1, 2, 3, 4]).buffer,
    item: item(),
    ...overrides,
  };
}

function cogLayer(overrides: Partial<CogLayer> = {}): CogLayer {
  return {
    kind: "cog",
    requestId: "req-2",
    id: "layer-2",
    name: "SCL",
    provenance: "local",
    opacity: 1,
    visible: true,
    runId: RUN,
    bytes: new Uint8Array([9, 8, 7]).buffer,
    item: item("local://run/scl"),
    ...overrides,
  };
}

describe("artifact names", () => {
  test("sanitise to lowercase [a-z0-9._-], collapsing every other run to one hyphen", () => {
    expect(sanitiseArtifactName("  NDVI / 2024 (final)! ")).toBe("ndvi-2024-final");
    expect(sanitiseArtifactName("ndvi.v2")).toBe("ndvi.v2");
    expect(sanitiseArtifactName("Nîmes")).toBe("n-mes");
  });

  test("fall back to `layer` when nothing safe survives", () => {
    expect(sanitiseArtifactName("***")).toBe("layer");
    expect(sanitiseArtifactName("")).toBe("layer");
    expect(sanitiseArtifactName("...")).toBe("layer");
  });

  test("filenames carry the first 8 characters of the run id and the kind's extension", () => {
    const registry = new ArtifactRegistry();
    const [png] = registry.addLayer(pngLayer());
    expect(png.name).toBe("ndvi-a1b2c3d4");
    expect(artifactFileName(png)).toBe("ndvi-a1b2c3d4.png");

    const [cog] = registry.addLayer(cogLayer());
    expect(artifactFileName(cog)).toBe("scl-a1b2c3d4.tif");
  });

  test("a second artifact with the same name in one Run is suffixed -2, then -3", () => {
    const registry = new ArtifactRegistry();
    const [first] = registry.addLayer(pngLayer());
    const [second] = registry.addLayer(pngLayer({ id: "layer-2", requestId: "req-2" }));
    const [third] = registry.addLayer(pngLayer({ id: "layer-3", requestId: "req-3" }));
    expect(first.name).toBe("ndvi-a1b2c3d4");
    expect(second.name).toBe("ndvi-a1b2c3d4-2");
    expect(third.name).toBe("ndvi-a1b2c3d4-3");
  });

  test("the same base name with a different extension does not collide", () => {
    const registry = new ArtifactRegistry();
    const [png, json] = registry.addLayer(pngLayer());
    expect(artifactFileName(png)).toBe("ndvi-a1b2c3d4.png");
    expect(artifactFileName(json)).toBe("ndvi-a1b2c3d4.json");
  });

  test("a shared name is resolved by kind, so a raster and its Item stay reachable", () => {
    const registry = new ArtifactRegistry();
    registry.addLayer(pngLayer());
    // Name alone is the layer's own bytes; kind reaches the provenance Item.
    expect(registry.get(RUN, "ndvi-a1b2c3d4")?.kind).toBe("png");
    expect(registry.get(RUN, "ndvi-a1b2c3d4", "stac-item")?.kind).toBe("stac-item");
    expect(registry.get(RUN, "ndvi-a1b2c3d4", "cog")).toBeUndefined();
  });
});

describe("ArtifactRegistry", () => {
  test("a layer contributes its bytes and, when it has one, its provenance Item", () => {
    const registry = new ArtifactRegistry();
    const artifacts = registry.addLayer(pngLayer());
    expect(artifacts.map((artifact) => artifact.kind)).toEqual(["png", "stac-item"]);
    expect(artifacts[0].bytes).toBe(4);
    expect(artifacts[0].mime).toBe("image/png");
    expect(artifacts[0].layerId).toBe("layer-1");

    const parsed = JSON.parse(new TextDecoder().decode(artifacts[1].data)) as StacItem;
    expect(parsed).toEqual(item());
  });

  test("a COG keeps its own bytes verbatim", () => {
    const registry = new ArtifactRegistry();
    const [cog] = registry.addLayer(cogLayer());
    expect(cog.kind).toBe("cog");
    expect(cog.mime).toBe("image/tiff");
    expect([...new Uint8Array(cog.data)]).toEqual([9, 8, 7]);
  });

  test("forRun exposes descriptors, never bytes", () => {
    const registry = new ArtifactRegistry();
    registry.addLayer(pngLayer());
    const descriptors = registry.forRun(RUN);
    expect(descriptors).toHaveLength(2);
    expect(descriptors[0]).toEqual({
      name: "ndvi-a1b2c3d4",
      kind: "png",
      mime: "image/png",
      bytes: 4,
      layerId: "layer-1",
    });
    expect("data" in descriptors[0]).toBe(false);
  });

  test("an omitted run id means the most recent Run that registered artifacts", () => {
    const registry = new ArtifactRegistry();
    registry.addLayer(pngLayer({ runId: "aaaaaaaa-1" }));
    registry.addLayer(cogLayer({ runId: "bbbbbbbb-2" }));
    expect(registry.get(undefined, "scl-bbbbbbbb")?.kind).toBe("cog");
    expect(registry.get("aaaaaaaa-1", "ndvi-aaaaaaaa")?.kind).toBe("png");
    expect(registry.get("aaaaaaaa-1", "scl-bbbbbbbb")).toBeUndefined();
  });

  test("a search is a pretty-printed ItemCollection that keeps matched and next", () => {
    const registry = new ArtifactRegistry();
    const search = registry.setSearch(RUN, [item("scene-1"), item("scene-2")], 12, "cursor-2");
    expect(search.name).toBe("scenes-a1b2c3d4");
    expect(search.kind).toBe("stac-items");
    const text = new TextDecoder().decode(search.data);
    expect(text.startsWith('{\n  "type": "FeatureCollection"')).toBe(true);
    const parsed = JSON.parse(text) as {
      type: string;
      items: StacItem[];
      matched: number;
      next?: string;
    };
    expect(parsed.type).toBe("FeatureCollection");
    expect(parsed.items).toEqual([item("scene-1"), item("scene-2")]);
    expect(parsed.matched).toBe(12);
    expect(parsed.next).toBe("cursor-2");
  });

  test("a search without a next cursor omits the key, as the worker's collection does", () => {
    const registry = new ArtifactRegistry();
    const parsed = JSON.parse(new TextDecoder().decode(registry.setSearch(RUN, [], 0).data)) as {
      next?: string;
    };
    expect("next" in parsed).toBe(false);
  });

  test("removing a layer drops its artifacts and descriptors", () => {
    const registry = new ArtifactRegistry();
    registry.addLayer(pngLayer());
    registry.addLayer(cogLayer());
    registry.removeLayer("layer-1");
    expect(registry.forRun(RUN).map((artifact) => artifact.kind)).toEqual(["cog", "stac-item"]);
    expect(registry.get(RUN, "ndvi-a1b2c3d4")).toBeUndefined();
    expect(registry.get(RUN, "scl-a1b2c3d4")?.kind).toBe("cog");
  });

  test("clearing the current search drops its artifact and the empty Run", () => {
    const registry = new ArtifactRegistry();
    registry.addLayer(pngLayer({ runId: "aaaaaaaa-1" }));
    registry.setSearch("bbbbbbbb-2", [item()], 1);
    registry.clearSearch();
    expect(registry.get("bbbbbbbb-2", "scenes-bbbbbbbb")).toBeUndefined();
    // The cleared Run registered no other artifact, so it is not "the latest".
    expect(registry.latestRunId()).toBe("aaaaaaaa-1");
    expect(registry.get(undefined, "ndvi-aaaaaaaa")?.kind).toBe("png");
  });

  test("a search in a later Run replaces the previous Run's search artifact", () => {
    const registry = new ArtifactRegistry();
    registry.setSearch("aaaaaaaa-1", [item("old")], 1);
    registry.setSearch("bbbbbbbb-2", [item("new")], 1);
    expect(registry.get("aaaaaaaa-1", "scenes-aaaaaaaa")).toBeUndefined();
    expect(registry.get("bbbbbbbb-2", "scenes-bbbbbbbb")?.kind).toBe("stac-items");
  });
});

describe("formatBytes", () => {
  test("matches the rail's example and keeps small sizes readable", () => {
    expect(formatBytes(1_101_005)).toBe("1.05 MiB");
    expect(formatBytes(4 * 1024 * 1024)).toBe("4.00 MiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(512)).toBe("512 B");
  });
});
