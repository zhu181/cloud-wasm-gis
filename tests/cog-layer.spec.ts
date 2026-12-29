import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import { assertLayerPaints, projectBbox } from "./helpers/render.ts";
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
  const errors = collectErrors(page);

  await page.goto("/");

  // Draw an AOI where the map opens, like the star chain does.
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
      'ctx.log.info("layer " + id); ' +
      // Fit the scene's own footprint so the COG fills the viewport; the
      // rendered-pixel check below projects this bbox onto the screenshot.
      'ctx.log.info("bbox " + JSON.stringify(scene.bbox)); ' +
      "await ctx.map.fit(scene.bbox);",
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

  // The layer must actually paint, not just be listed (retro finding #1):
  // canvas count, the deck tree and the row all passed while the SCL layer
  // drew near-black — twice. 801eeb1 made the layer draw; this guards the
  // regression class itself, so a layer that stops painting fails here.
  const bbox = JSON.parse(/bbox (\[[^\]]*\])/.exec(logs)?.[1] ?? "[]") as [
    number,
    number,
    number,
    number,
  ];
  expect(bbox).toHaveLength(4);
  await assertLayerPaints(page, await projectBbox(page, bbox), () =>
    cogRow.getByTestId("toggle-layer").click(),
  );
});

test("row controls: hide, opacity and rank on the COG and PNG tiers", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);

  await page.goto("/");

  // Draw an AOI where the map opens, like the star chain does.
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

  // One COG tier row, then two PNG rows from ctx.map.addLayer's MapImage path,
  // so the divider and rank arithmetic have something on both sides.
  await setScript(
    page,
    'const scenes = await ctx.stac.search({ bbox: AOI, datetime: "2024-01-01/2024-12-31", limit: 6 }); ' +
      "const scene = scenes.items.find((item) => item.assets.scl) ?? scenes.items[0]; " +
      'const cog = await ctx.raster.load(scene, { asset: "scl" }); ' +
      'const cogId = await ctx.map.addLayer("SCL", cog.data); ' +
      // Two tiny PNG tiers rows via the MapImage path, so the divider and rank
      // arithmetic have something on both sides.
      'const img = (name) => ctx.map.addLayer(name, { width: 2, height: 2, values: [0, 0.5, 1, 0.25] }, { bbox: AOI, palette: "gray" }); ' +
      'const a = await img("pixel A"); ' +
      'const b = await img("pixel B"); ' +
      'ctx.log.info("ids " + cogId + " " + a + " " + b);',
  );
  await page.getByTestId("run-button").click();
  await expect(page.locator('[data-testid="layer-item"][data-kind="png"]')).toHaveCount(2, {
    timeout: 240_000,
  });

  const rows = page.locator('[data-testid="layer-item"]');
  // Top of the list is the topmost on the map: the COG tier sits above the
  // PNGs, newest first within each tier.
  await expect(rows.nth(0)).toHaveAttribute("data-name", "SCL");
  await expect(rows.nth(1)).toHaveAttribute("data-name", "pixel B");
  await expect(rows.nth(2)).toHaveAttribute("data-name", "pixel A");
  await expect(page.locator(".tier-divider")).toHaveCount(1);

  // New layers arrived at the top of their tier: pixel B cannot rise further,
  // and the COG at the top of its own tier cannot leave it either.
  await expect(rows.nth(1).getByTestId("raise-layer")).toBeDisabled();
  await expect(rows.nth(0).getByTestId("raise-layer")).toBeDisabled();

  // Lower pixel B, within the PNG tier only.
  await rows.nth(1).getByTestId("lower-layer").click();
  await expect(rows.nth(2)).toHaveAttribute("data-name", "pixel B");
  await expect(rows.nth(2).getByTestId("lower-layer")).toBeDisabled();

  // Hiding is a paint flip: the row stays, the map's paint property follows.
  const pngRow = rows.nth(0);
  await pngRow.getByTestId("toggle-layer").click();
  await expect(pngRow).toHaveClass(/layer-hidden/);
  await expect(pngRow.getByTestId("toggle-layer")).toHaveAttribute("aria-pressed", "false");
  await pngRow.getByTestId("toggle-layer").click();
  await expect(pngRow).not.toHaveClass(/layer-hidden/);

  // Opacity sticks: the slider writes the registry, MapView writes the paint.
  await pngRow.getByTestId("layer-opacity").fill("45");
  await expect(pngRow.getByTestId("layer-opacity")).toHaveValue("45");

  // Zoom to layer is UI-only: the viewport moves, the map gains no sources.
  const center = () =>
    page.evaluate(() => {
      const map = (
        document.querySelector('[data-testid="map"]') as HTMLDivElement & {
          __map?: { getCenter(): { lng: number; lat: number }; getZoom(): number };
        }
      ).__map;
      if (map === undefined) throw new Error("no __map seam");
      return { lng: map.getCenter().lng, lat: map.getCenter().lat, zoom: map.getZoom() };
    });
  const before = await center();
  // The COG's extent is read from its own georeferencing.
  const cogZoom = rows.nth(0).getByTestId("zoom-layer");
  await expect(cogZoom).toBeEnabled({ timeout: 60_000 });
  await cogZoom.click();
  await page.waitForFunction(
    (prev) => {
      const map = (
        document.querySelector('[data-testid="map"]') as HTMLDivElement & {
          __map?: { getCenter(): { lng: number; lat: number } };
        }
      ).__map;
      return (
        map !== undefined && (map.getCenter().lng !== prev.lng || map.getCenter().lat !== prev.lat)
      );
    },
    before,
    { timeout: 15_000 },
  );
  const cogCenter = await center();
  // The viewport moved; a scene's extent can be near the drawn AOI, so the
  // zoom level may not rise — the move itself is what "zoom to layer" claims.
  expect(cogCenter).not.toEqual(before);
  // The PNG's zoom aims at its registration bbox (the drawn AOI), a different
  // frame from the scene's extent — what matters is that the viewport moves.
  await pngRow.getByTestId("zoom-layer").click();
  await page.waitForFunction(
    (prev) => {
      const map = (
        document.querySelector('[data-testid="map"]') as HTMLDivElement & {
          __map?: { getCenter(): { lng: number; lat: number } };
        }
      ).__map;
      return (
        map !== undefined && (map.getCenter().lng !== prev.lng || map.getCenter().lat !== prev.lat)
      );
    },
    cogCenter,
    { timeout: 15_000 },
  );

  // The AOI must survive a run: PNG overlays move to the top of the style, so
  // MapView re-moves the annotations above them.
  const order = await page.evaluate(() => {
    const map = (
      document.querySelector('[data-testid="map"]') as HTMLDivElement & {
        __map?: { getStyle(): { layers: { id: string }[] } };
      }
    ).__map;
    if (map === undefined) throw new Error("no __map seam");
    return map.getStyle().layers.map((layer) => layer.id);
  });
  const topPng = Math.max(...order.map((id, i) => (id.startsWith("layer-") ? i : -1)));
  expect(order.indexOf("bbox-aoi")).toBeGreaterThan(topPng);

  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
