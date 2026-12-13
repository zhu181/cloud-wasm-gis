import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import { setScript } from "./helpers/script.ts";

/**
 * `ctx.raster.open` / `readBand` / `stats` from a script (#37): the other half
 * of the pinned raster surface. The handle is what turns COG bytes back into
 * pixels, so a script can read a band without re-reading the whole file.
 *
 * The unit tests boot the real wasm in node; what this spec adds is the wiring
 * only a browser has: the methods really are on `ctx` inside the worker, the
 * handle survives the postMessage boundary as plain fields, and the run ends
 * without an error (docs/ctx-api.md §3, §9).
 */

test("ctx.raster.open → readBand → stats reads a COG the script just wrote", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectErrors(page);

  await page.goto("/");
  await expect(page.getByTestId("map")).toBeVisible();

  await setScript(
    page,
    "const w = 4, h = 3; " +
      // 1..10 are valid; NaN and the declared nodata are what stats must skip.
      "const values = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, NaN, -9999]); " +
      "const transform = new Float64Array([500000, 10, 0, 4000000, 0, -10]); " +
      "const bytes = await ctx.raster.writeCOG({ values, width: w, height: h, epsg: 32633, transform, nodata: -9999 }); " +
      "const handle = await ctx.raster.open(bytes); " +
      'ctx.log.info("handle " + handle.width + "x" + handle.height + " x " + handle.bands + " epsg " + handle.epsg + " nodata " + handle.nodata); ' +
      "const band = ctx.raster.readBand(handle, 0); " +
      'ctx.log.info("band " + band.length + " first " + band[0] + " kind " + band.constructor.name); ' +
      "const s = ctx.raster.stats(handle); " +
      'ctx.log.info("stats " + s.min + " " + s.max + " " + s.mean.toFixed(2) + " valid " + s.valid); ' +
      "handle.dispose(); " +
      // A disposed handle refuses reads rather than returning stale wasm memory.
      'try { ctx.raster.readBand(handle, 0); } catch (e) { ctx.log.info("after dispose: " + e.code + " " + e.message); }',
  );
  await page.getByTestId("run-button").click();

  const consolePane = page.getByTestId("console");
  try {
    await expect(consolePane.locator("pre")).toContainText("after dispose:", { timeout: 90_000 });
  } catch (error) {
    const runError = await page
      .getByTestId("run-error")
      .innerText()
      .catch(() => "(no run-error)");
    throw new Error(`no dispose line. run-error: ${runError}\n${String(error)}`);
  }
  if (!(await consolePane.evaluate((el) => (el as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  const logs = await consolePane.locator("pre").innerText();

  expect(logs).toContain("handle 4x3 x 1 epsg 32633 nodata -9999");
  expect(logs).toContain("band 12 first 1 kind Float64Array");
  // min/max/mean skip both NaN and -9999: 1..10, mean 5.5.
  expect(logs).toContain("stats 1 10 5.50 valid 10");
  expect(logs).toContain("after dispose: INVALID_INPUT");
  expect(logs).toMatch(/after dispose: INVALID_INPUT this raster handle was disposed/);

  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
