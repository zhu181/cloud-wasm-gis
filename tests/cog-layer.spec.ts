import { expect, test } from "@playwright/test";
import { setScript } from "./helpers/script.ts";

/**
 * A COG drawn on the GPU (docs/ctx-api.md §3b, worker-protocol §2 `cog`).
 *
 * This is the render half of the plugin chain: a script pulls real COG bytes
 * with `ctx.raster.load` and hands them to `ctx.map.addLayer`, which the main
 * thread gives to deck.gl's COGLayer instead of the MapLibre image path. What
 * only a browser can show is the last hop — that deck.gl actually mounts and
 * its canvas appears — so that is what this asserts, plus the registry row
 * that proves the worker's `addLayer` promise was acked.
 *
 * The asset is `scl` (scene classification): one 20 m band, a few MB, which
 * keeps the test honest without downloading a 100 MB visual mosaic.
 */

const TIMEOUT = 300_000;

test("ctx.raster.load → ctx.map.addLayer(cog) paints a deck.gl layer", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/");

  // Draw an AOI over the Netherlands, like the star chain does.
  await page.getByTestId("draw-bbox").click();
  const map = page.getByTestId("map");
  const box = (await map.boundingBox()) ?? { x: 0, y: 0, width: 800, height: 600 };
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - 80, cy - 60);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy + 60, { steps: 8 });
  await page.mouse.up();

  await expect(page.getByTestId("stac-result").first()).toBeVisible({ timeout: 120_000 });
  await page.getByTestId("stac-result").first().click();

  // One line: the editor's EditContext path is reliable for single-line text.
  await setScript(
    page,
    'const scenes = await ctx.stac.search({ bbox: AOI, datetime: "2024-01-01/2024-12-31", limit: 6 }); ' +
      // The clicked scene may ship no SCL asset (a few S2 tiles do not); the
      // test needs one that does, otherwise the run fails on a NOT_FOUND.
      "const scene = scenes.items.find((item) => item.assets.scl) ?? scenes.items[0]; " +
      'ctx.log.info("load " + scene.id); ' +
      'const cog = await ctx.raster.load(scene, { asset: "scl" }); ' +
      'ctx.log.info("bytes " + cog.bytes); ' +
      'const id = await ctx.map.addLayer("SCL", cog.data); ' +
      'ctx.log.info("layer " + id);',
  );
  await page.getByTestId("run-button").click();

  const cogRow = page.locator('[data-testid="layer-item"][data-kind="cog"]');
  try {
    await expect(cogRow).toBeVisible({ timeout: 240_000 });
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
  await expect(cogRow).toContainText("SCL");
  // Provenance badge: local:// hrefs, produced in this browser (ctx-api §2).
  await expect(cogRow.locator("[data-provenance]")).toHaveAttribute("data-provenance", "local");

  // deck.gl mounts its own canvas over the MapLibre one (interleaved: false),
  // and the run really went through load → addLayer (not the sample script).
  await expect(page.locator(".map canvas")).toHaveCount(2, { timeout: 60_000 });
  const consolePane = page.getByTestId("console");
  if (!(await consolePane.evaluate((el) => (el as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  const logs = await consolePane.locator("pre").innerText();
  expect(logs).toMatch(/bytes [1-9]\d*/);
  expect(logs).toContain("layer ");
  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
