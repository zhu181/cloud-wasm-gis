import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import { setScript } from "./helpers/script.ts";

/**
 * A script's `ctx.map.fit` moves the camera (issue #50, ctx-api §3b).
 *
 * The viewport is main's state — a script cannot read it back — so the proof is
 * the map instance MapView parks on its container (`data-testid="map"` →
 * `__map`), the same seam tests/aoi.spec.ts reads. The box is deliberately small
 * and inside the default basemap's coverage: small enough that an uncapped fit
 * would land well above zoom 12 (so `maxZoom: 12` is what the assertion on zoom
 * measures, not the canvas size), and over Beijing so the tile requests the new
 * view triggers do not add third-party failures to the quiet-console check.
 */

interface View {
  lng: number;
  lat: number;
  zoom: number;
}

async function view(page: import("@playwright/test").Page): Promise<View> {
  return page.evaluate(() => {
    const map = (
      document.querySelector('[data-testid="map"]') as
        | (HTMLElement & {
            __map?: { getCenter(): { lng: number; lat: number }; getZoom(): number };
          })
        | null
    )?.__map;
    if (!map) throw new Error("map instance not exposed on [data-testid=map]");
    const center = map.getCenter();
    return { lng: center.lng, lat: center.lat, zoom: map.getZoom() };
  });
}

async function runScript(page: import("@playwright/test").Page, script: string) {
  await setScript(page, script);
  await page.getByTestId("run-button").click();
  const consolePane = page.getByTestId("console");
  await expect(consolePane).toBeVisible();
  if (!(await consolePane.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  return consolePane.locator("pre");
}

test("ctx.map.fit moves the map to the box, and the script continues after it", async ({
  page,
}) => {
  // The worker boots and fetches the wasm kernel on first use, like every
  // other run spec.
  test.setTimeout(300_000);
  const errors = collectErrors(page);
  await page.goto("/");
  await expect(page.getByTestId("map")).toBeVisible();

  const before = await view(page);

  // The console line is posted after the await, so seeing it means the run was
  // acked — a promise that resolved on send would print it before the move.
  const log = await runScript(
    page,
    "await ctx.map.fit([116.40, 39.90, 116.44, 39.94], { maxZoom: 12 });\n" +
      'ctx.log.info("fitted");\n',
  );
  await expect(log).toContainText("fitted", { timeout: 120_000 });
  await expect(log).toContainText("run finished");
  await expect(page.getByTestId("run-error")).toHaveCount(0);

  const after = await view(page);
  expect(after.lng).toBeCloseTo(116.42, 2);
  expect(after.lat).toBeCloseTo(39.92, 2);
  // maxZoom, not the box: the fit alone would go past 12.
  expect(after.zoom).toBe(12);
  expect(Math.abs(after.lng - before.lng)).toBeGreaterThan(0.02);
  expect(errors).toEqual([]);
});
