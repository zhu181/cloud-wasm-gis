import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

/**
 * The drawn AOI survives mouseup (issue #45).
 *
 * The rectangle is MapLibre state — the `bbox-aoi` GeoJSON source and its line
 * layer — which no DOM node exposes, so MapView parks the map instance on its
 * container (`data-testid="map"` → `__map`) and these tests read the sources
 * through it. The toolbar readout (`<code>`) is the DOM side of the same
 * state.
 *
 * Like the star chain, the drag triggers a real STAC search; the assertions
 * here only read map state, so that search is background noise.
 */

interface AoiState {
  features: number;
  draft: number;
  visibility: string | undefined;
}

async function aoiState(page: import("@playwright/test").Page): Promise<AoiState> {
  return page.evaluate(async () => {
    const map = (
      document.querySelector('[data-testid="map"]') as
        | (HTMLElement & {
            __map?:
              | {
                  getSource(
                    id: string,
                  ): { getData(): Promise<{ features: unknown[] }> } | undefined;
                  getLayoutProperty(id: string, prop: string): unknown;
                }
              | undefined;
          })
        | null
    )?.__map;
    if (!map) throw new Error("map instance not exposed on [data-testid=map]");
    const aoi = await map.getSource("bbox-aoi")?.getData();
    const draft = await map.getSource("bbox-draft")?.getData();
    return {
      features: aoi?.features.length ?? 0,
      draft: draft?.features.length ?? 0,
      visibility: map.getLayoutProperty("bbox-aoi", "visibility") as string | undefined,
    };
  });
}

/** Drags an AOI across the middle of the map canvas, like the star chain does. */
async function dragAoi(page: import("@playwright/test").Page): Promise<void> {
  const map = page.getByTestId("map");
  const box = (await map.boundingBox()) ?? { x: 0, y: 0, width: 800, height: 600 };
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - 60, cy - 40);
  await page.mouse.down();
  await page.mouse.move(cx + 60, cy + 40, { steps: 8 });
  await page.mouse.up();
}

test("the drawn rectangle persists after mouseup", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);

  await expect(page.locator(".map-toolbar code")).toBeVisible();
  expect(await aoiState(page)).toMatchObject({ features: 1 });
  expect(errors).toEqual([]);
});

/**
 * The basemap's tiles are somebody else's server: AMap answers inside China,
 * and a CI runner may reach none of the four. MapLibre's `load` waits for
 * every tile manager, so gating the overlays on it left the AOI with no source
 * to draw into — the readout appeared and the rectangle never did, which is
 * exactly how the deploy's smoke test failed. The overlays now hang off
 * `style.load`, which needs the style and nothing else.
 */
test("the AOI draws even when the basemap never loads", async ({ page }) => {
  // Left unanswered rather than aborted: an aborted tile counts as a finished
  // (failed) request, while a hanging one is what a blocked host looks like —
  // and only a hanging one keeps the tile manager from reporting loaded.
  await page.route(/(autonavi|arcgisonline|eox|openstreetmap)/, () => {});
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);

  await expect(page.locator(".map-toolbar code")).toBeVisible();
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 1 });
});

test("Show AOI hides and re-shows the rectangle without dropping it", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);
  await expect(page.locator(".map-toolbar code")).toBeVisible();

  await page.getByTestId("show-aoi").uncheck();
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 1, visibility: "none" });
  // Hiding is a paint flip: the readout keeps stating the value.
  await expect(page.locator(".map-toolbar code")).toBeVisible();

  await page.getByTestId("show-aoi").check();
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 1, visibility: "visible" });
});

test("Clear AOI empties the rectangle and the readout", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);
  await expect(page.locator(".map-toolbar code")).toBeVisible();

  await page.getByTestId("clear-aoi").click();
  await expect(page.locator(".map-toolbar code")).toHaveCount(0);
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 0 });
  // Nothing to clear twice.
  await expect(page.getByTestId("clear-aoi")).toBeDisabled();
});

test("a second drag replaces the settled AOI", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);
  await expect(page.locator(".map-toolbar code")).toBeVisible();

  const readout = await page.locator(".map-toolbar code").innerText();
  // The first mouseup left draw mode, so re-arm it before drawing again.
  await page.getByTestId("draw-bbox").click();
  // A different rectangle, so the readout has to change.
  const map = page.getByTestId("map");
  const box = (await map.boundingBox()) ?? { x: 0, y: 0, width: 800, height: 600 };
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator(".map-toolbar code")).not.toHaveText(readout);
  // One rectangle, not an accumulation.
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 1 });
});

test("a basemap switch keeps the drawn AOI", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);
  await expect(page.locator(".map-toolbar code")).toBeVisible();

  await page.getByTestId("basemap").selectOption("osm");
  await expect(page.getByTestId("basemap-warning")).toHaveCount(0);
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 1, visibility: "visible" });
});

test("Escape during a drag keeps the settled AOI and drops the draft", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  await dragAoi(page);
  await expect(page.locator(".map-toolbar code")).toBeVisible();
  const readout = await page.locator(".map-toolbar code").innerText();

  // Start a second drag and abandon it mid-gesture.
  const map = page.getByTestId("map");
  const box = (await map.boundingBox()) ?? { x: 0, y: 0, width: 800, height: 600 };
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 4 });
  await page.keyboard.press("Escape");
  await page.mouse.up();

  await expect(page.locator(".map-toolbar code")).toHaveText(readout);
  await expect.poll(() => aoiState(page)).toMatchObject({ features: 1, draft: 0 });
});

test("a mouseup released off the canvas leaves no draft behind", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("draw-bbox").click();
  const map = page.getByTestId("map");
  const box = (await map.boundingBox()) ?? { x: 0, y: 0, width: 800, height: 600 };
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + 100, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();

  await expect.poll(() => aoiState(page)).toMatchObject({ draft: 0 });
});
