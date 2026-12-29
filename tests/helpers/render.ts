import { expect, type Page } from "@playwright/test";
import { footprintStats, type PixelRegion } from "./pixels.ts";

/**
 * Rendered-pixel assertion for a COG layer (retro finding #1).
 *
 * Canvas count, deck-tree mounts and layer rows all pass while the layer draws
 * black or nothing — the bug that shipped twice. This screenshots the map
 * element and measures the layer's footprint, so a layer that never paints
 * fails here instead of staying green.
 */

/** Project a WGS84 bbox to a CSS-pixel region relative to the map element. */
export async function projectBbox(
  page: Page,
  bbox: [number, number, number, number],
): Promise<PixelRegion> {
  return page.evaluate(([w, s, e, n]) => {
    const map = (
      document.querySelector('[data-testid="map"]') as
        | (HTMLElement & {
            __map?: { project(point: [number, number]): { x: number; y: number } };
          })
        | null
    )?.__map;
    if (map === undefined) throw new Error("no __map seam");
    const points = [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
    ].map(([lng, lat]) => map.project([lng!, lat!]));
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    return {
      x: Math.min(...xs),
      y: Math.min(...ys),
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    };
  }, bbox);
}

async function mapBox(page: Page): Promise<{ width: number; height: number }> {
  const box = await page.getByTestId("map").boundingBox();
  if (box === null) throw new Error("map has no bounding box");
  return box;
}

function screenshotMap(page: Page): Promise<Buffer> {
  return page.getByTestId("map").screenshot();
}

/**
 * Assert the layer in `region` actually drew pixels:
 *   1. the footprint is not a flat colour (range > 0) — catches a near-black
 *      or empty draw, not just a missing canvas; and
 *   2. it differs from the basemap-only frame — toggling the layer off is a
 *      paint flip, so the same camera gives a clean reference.
 *
 * `toggle` hides every layer row under test; calling it twice restores them.
 */
export async function assertLayerPaints(
  page: Page,
  region: PixelRegion,
  toggle: () => Promise<void>,
): Promise<void> {
  const box = await mapBox(page);
  const stats = async (png: Buffer, reference?: Buffer) =>
    footprintStats(png, region, box.width, box.height, reference);

  // Wait for the deck layer's tiles to paint. Today the SCL/f32 COG draws
  // near-black or nothing, so `range` stays 0 and this poll fails until
  // fix/cog-browser-rendering lands.
  await expect
    .poll(async () => (await stats(await screenshotMap(page))).range, {
      timeout: 30_000,
      message: "the COG layer drew nothing (uniform footprint) — see fix/cog-browser-rendering",
    })
    .toBeGreaterThan(0);

  const withLayer = await screenshotMap(page);
  await toggle();
  // A paint flip, not a removal: wait for deck to redraw without the layer.
  await expect
    .poll(async () => (await stats(await screenshotMap(page), withLayer)).changedFraction, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0.05);
  const withoutLayer = await screenshotMap(page);
  await toggle();

  const measured = await stats(withLayer, withoutLayer);
  expect(measured.range).toBeGreaterThan(0);
  expect(measured.changedFraction).toBeGreaterThan(0.05);
}
