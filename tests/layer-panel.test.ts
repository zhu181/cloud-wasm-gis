// The layer row's disabled export states (issue #36 review): the state is
// reachable only from a layer's own data (empty bytes, no provenance Item), so
// it is tested here at the rendering seam — disabled, described, explained.

import { describe, expect, test } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { LayerPanel, StacResults } from "../src/map/LayerPanel.tsx";
import type { LayerExtent, PngLayer } from "../src/map/layers.ts";
import type { StacItem } from "../src/worker/protocol.ts";

function stacItem(): StacItem {
  return {
    type: "Feature",
    id: "local://run/ndvi",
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
    runId: "run-1",
    url: "blob:png",
    bbox: [-1, -1, 1, 1],
    bytes: new Uint8Array([1, 2, 3, 4]).buffer,
    item: stacItem(),
    ...overrides,
  };
}

function documentFor(markup: string): Document {
  const window = new Window();
  window.document.body.innerHTML = markup;
  return window.document as unknown as Document;
}

function renderLayers(layer: PngLayer, extents: Record<string, LayerExtent> = {}): Document {
  return documentFor(
    renderToStaticMarkup(
      createElement(LayerPanel, {
        layers: [layer],
        onDownload: () => {},
        onRemove: () => {},
        onToggle: () => {},
        onOpacity: () => {},
        onMove: () => {},
        extents,
        onZoom: () => {},
      }),
    ),
  );
}

describe("layer row controls", () => {
  test("a hidden layer is dimmed and its eye button reads Show", () => {
    const layer = pngLayer({ visible: false });
    const document = renderLayers(layer);
    const eye = document.querySelector('[data-testid="toggle-layer"]') as HTMLButtonElement;

    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(eye.getAttribute("aria-label")).toBe("Show NDVI");
    expect(document.querySelector(".row.layer")?.className).toContain("layer-hidden");
  });

  test("a visible layer's eye button reads Hide and is pressed", () => {
    const document = renderLayers(pngLayer());
    const eye = document.querySelector('[data-testid="toggle-layer"]') as HTMLButtonElement;

    expect(eye.getAttribute("aria-pressed")).toBe("true");
    expect(eye.getAttribute("aria-label")).toBe("Hide NDVI");
  });

  test("a lone layer of its kind cannot move up or down", () => {
    const document = renderLayers(pngLayer());
    const raise = document.querySelector('[data-testid="raise-layer"]') as HTMLButtonElement;
    const lower = document.querySelector('[data-testid="lower-layer"]') as HTMLButtonElement;

    expect(raise.disabled).toBe(true);
    expect(lower.disabled).toBe(true);
    expect(raise.getAttribute("aria-label")).toBe("Move NDVI up");
  });

  test("the opacity slider mirrors the layer's opacity in 0–100 terms", () => {
    const document = renderLayers(pngLayer({ opacity: 0.5 }));
    const slider = document.querySelector('[data-testid="layer-opacity"]') as HTMLInputElement;

    expect(slider.value).toBe("50");
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("100");
    expect(slider.step).toBe("5");
    expect(slider.getAttribute("aria-label")).toBe("Opacity of NDVI");
  });

  test("the row carries its provenance", () => {
    const document = renderLayers(pngLayer({ provenance: "stac" }));
    const row = document.querySelector('[data-testid="layer-item"]') as HTMLElement;

    expect(row.getAttribute("data-provenance")).toBe("stac");
  });

  test("a layer with an extent has zoom enabled", () => {
    const layer = pngLayer();
    const document = renderLayers(layer, { [layer.id]: layer.bbox });
    const zoom = document.querySelector('[data-testid="zoom-layer"]') as HTMLButtonElement;

    expect(zoom.disabled).toBe(false);
    expect(zoom.getAttribute("aria-describedby")).toBeNull();
    expect(zoom.getAttribute("aria-label")).toBe("Zoom to NDVI");
  });

  test("a layer with no resolvable extent disables zoom, with its reason", () => {
    const layer = pngLayer();
    const document = renderLayers(layer, { [layer.id]: "none" });
    const zoom = document.querySelector('[data-testid="zoom-layer"]') as HTMLButtonElement;
    const whyId = `zoom-why-${layer.id}`;

    expect(zoom.disabled).toBe(true);
    expect(zoom.getAttribute("aria-describedby")).toBe(whyId);
    expect(document.getElementById(whyId)?.textContent).toBe(
      "Neither the layer nor its provenance Item carries an extent.",
    );
  });

  test("an extent still being read disables zoom with a waiting reason", () => {
    const document = renderLayers(pngLayer());
    const zoom = document.querySelector('[data-testid="zoom-layer"]') as HTMLButtonElement;

    expect(zoom.disabled).toBe(true);
    expect(zoom.getAttribute("title")).toBe("This layer's extent is still being read.");
  });
});

describe("layer export buttons", () => {
  test("an empty raster is disabled and points at its accessible explanation", () => {
    const layer = pngLayer({ bytes: new ArrayBuffer(0) });
    const document = renderLayers(layer);
    const button = document.querySelector('[data-testid="download-png"]') as HTMLButtonElement;
    const whyId = `why-${layer.id}-png`;

    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-describedby")).toBe(whyId);
    expect(document.getElementById(whyId)?.textContent).toBe(
      "No encoded PNG bytes were retained for this layer.",
    );
  });

  test("a layer with bytes and an Item has both exports enabled", () => {
    const document = renderLayers(pngLayer());
    const raster = document.querySelector('[data-testid="download-png"]') as HTMLButtonElement;
    const item = document.querySelector('[data-testid="download-stac-item"]') as HTMLButtonElement;

    expect(raster.disabled).toBe(false);
    expect(raster.getAttribute("aria-describedby")).toBeNull();
    expect(item.disabled).toBe(false);
    expect(item.getAttribute("aria-describedby")).toBeNull();
    expect(document.querySelectorAll(".sr-only[id^='why-']")).toHaveLength(0);
  });

  test("a layer without a provenance Item disables only the STAC export, with its reason", () => {
    const layer = pngLayer({ item: undefined });
    const document = renderLayers(layer);
    const raster = document.querySelector('[data-testid="download-png"]') as HTMLButtonElement;
    const item = document.querySelector('[data-testid="download-stac-item"]') as HTMLButtonElement;
    const whyId = `why-${layer.id}-json`;

    expect(raster.disabled).toBe(false);
    expect(item.disabled).toBe(true);
    expect(item.getAttribute("aria-describedby")).toBe(whyId);
    expect(document.getElementById(whyId)?.textContent).toBe(
      "This layer arrived without a provenance STAC Item.",
    );
  });

  test("an empty Scenes search disables its export with an explanation", () => {
    const document = documentFor(
      renderToStaticMarkup(
        createElement(StacResults, {
          items: [],
          selectedId: null,
          onSelect: () => {},
          onDownload: () => {},
        }),
      ),
    );
    const button = document.querySelector('[data-testid="download-scenes"]') as HTMLButtonElement;
    const whyId = button.getAttribute("aria-describedby");

    expect(button.disabled).toBe(true);
    expect(whyId).toBe("scenes-download-why");
    expect(document.getElementById(whyId!)?.textContent).toBe(
      "No scenes to export — draw a box or run a search first.",
    );
  });
});

describe("StacResults reachability (#73)", () => {
  /** A scene the browser can read. */
  function readableScene(): StacItem {
    return {
      type: "Feature",
      id: "S2B_33UUP_readable",
      collection: "sentinel-2-l2a",
      bbox: [10, 49, 11, 50],
      geometry: null,
      properties: { datetime: "2024-01-01T00:00:00Z", processed_by: "stac" },
      assets: { visual: { href: "https://e84.test/a.tif" } },
    } as StacItem;
  }

  /** The same scene, but its only raster lives behind s3:// — unreadable in a page. */
  function s3Scene(): StacItem {
    return {
      ...readableScene(),
      id: "S2B_33UUP_s3",
      assets: { data: { href: "s3://bucket/a.tif" } },
    } as StacItem;
  }

  function render(items: StacItem[]): Document {
    return documentFor(
      renderToStaticMarkup(
        createElement(StacResults, {
          items,
          selectedId: null,
          onSelect: () => {},
          onDownload: () => {},
        }),
      ),
    );
  }

  test("an unreadable scene still lists, marked, with its click disabled", () => {
    const doc = render([readableScene(), s3Scene()]);
    const rows = [...doc.querySelectorAll('[data-testid="stac-result"]')];
    expect(rows).toHaveLength(2);

    const [ok, unreachable] = rows as unknown as HTMLButtonElement[];
    expect(ok!.disabled).toBe(false);
    expect(ok!.dataset.readable).toBe("true");
    expect(ok!.textContent).not.toContain("not readable");

    expect(unreachable!.disabled).toBe(true);
    expect(unreachable!.dataset.readable).toBe("false");
    expect(unreachable!.textContent).toContain("not readable");
    // The tooltip is the whole explanation: which item, why, and what still works.
    expect(unreachable!.title).toContain("s3://");
    expect(unreachable!.title).toContain("add-as-layer is disabled");
    expect(unreachable!.title).toContain("exports");
  });

  test("the panel says how many cannot become a layer, and says nothing when all can", () => {
    const mixed = render([readableScene(), s3Scene()]);
    expect(mixed.querySelector('[data-testid="stac-unreadable-note"]')?.textContent).toContain(
      "1 of 2 cannot become a layer",
    );

    const allReadable = render([readableScene()]);
    expect(allReadable.querySelector('[data-testid="stac-unreadable-note"]')).toBeNull();
  });
});
