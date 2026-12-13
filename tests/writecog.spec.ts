import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import { setScript } from "./helpers/script.ts";

/**
 * `ctx.raster.writeCOG` from a script (#37): a window the script hands over
 * becomes COG bytes `ctx.map.addLayer` draws on the GPU.
 *
 * The pixels are synthesized in the script — no STAC, no network — so what this
 * spec proves is exactly what a unit test cannot: the method is on the real
 * `ctx`, its bytes are a COG the main thread accepts, and deck.gl mounts them.
 *
 * Two contract adjustments came out of wiring this up (docs/ctx-api.md §3):
 * encoding needs the lazily loaded wasm module, so `writeCOG` is async even
 * though the encode itself is a synchronous kernel call; and deck.gl's COGLayer
 * renders unsigned-integer samples only, so a drawable COG asks for `dtype`
 * "u8"/"u16" (the default "f64" is the lossless export encoding).
 */

test("ctx.raster.writeCOG → ctx.map.addLayer(cog) paints a deck.gl layer", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectErrors(page);

  await page.goto("/");
  await expect(page.getByTestId("map")).toBeVisible();

  await setScript(
    page,
    "const w = 64, h = 64; " +
      "const values = new Float64Array(w * h); " +
      // u8 whole numbers: the sample format deck.gl's COGLayer can draw.
      "for (let i = 0; i < values.length; i++) values[i] = i % 255; " +
      // A window in EPSG:4326, the shape ctx.raster.window hands back, placed
      // around the map's initial view (Beijing, zoom 9) so deck.gl loads its
      // tiles rather than only opening the source.
      "const transform = new Float64Array([116.231, 0.005, 0, 40.067, 0, -0.005]); " +
      'const bytes = await ctx.raster.writeCOG({ values, width: w, height: h, epsg: 4326, transform, nodata: 255, dtype: "u8" }); ' +
      'ctx.log.info("cog bytes " + bytes.byteLength); ' +
      'const id = await ctx.map.addLayer("synthetic", bytes); ' +
      'ctx.log.info("layer " + id);',
  );
  await page.getByTestId("run-button").click();

  const cogRow = page.locator('[data-testid="layer-item"][data-kind="cog"]');
  try {
    await expect(cogRow).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    const consolePane = page.getByTestId("console");
    if (!(await consolePane.evaluate((el) => (el as unknown as { open: boolean }).open))) {
      await consolePane.locator("summary").click();
    }
    const logs = await consolePane
      .locator("pre")
      .innerText()
      .catch(() => "(no console)");
    const runError = await page
      .getByTestId("run-error")
      .innerText()
      .catch(() => "(no run-error)");
    throw new Error(`no cog layer. console:\n${logs}\nrun-error: ${runError}\n${String(error)}`);
  }
  await expect(cogRow).toContainText("synthetic");
  await expect(cogRow.locator("[data-provenance]")).toHaveAttribute("data-provenance", "local");

  // deck.gl mounts its own canvas over the MapLibre one (interleaved: false).
  await expect(page.locator(".map canvas")).toHaveCount(2, { timeout: 60_000 });

  const consolePane = page.getByTestId("console");
  if (!(await consolePane.evaluate((el) => (el as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  const logs = await consolePane.locator("pre").innerText();
  expect(logs).toMatch(/cog bytes [1-9]\d*/);
  expect(logs).toContain("layer ");
  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
