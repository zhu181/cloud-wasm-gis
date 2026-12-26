// The gallery's examples, executed (#83): the documentation bar is that an
// example is not prose but a script CI actually runs. gallery.spec.ts proves
// they open; this spec proves they work — through the same panel, the same
// worker and the real network as a user.
//
// Each example gets the treatment its own row advertises: a drawn AOI where
// the row says "draw an AOI first", a plugin upload where it says "your own
// plugin", and — for the CDSE job — the documented failure without a token,
// which is what a reader without an account will see.
import { expect, test, type Page } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

/** Open the gallery and click an example's Open button. */
async function openExample(page: Page, id: string): Promise<void> {
  const gallery = page.getByTestId("gallery-panel");
  if (!(await gallery.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await gallery.locator("summary").click();
  }
  await page.getByTestId(`gallery-open-${id}`).click();
  await expect(page.getByTestId("project-notice")).toContainText("imported", { timeout: 15_000 });
}

/** Drag a small AOI near the centre of the map (star-chain.spec.ts's shape). */
async function drawAoi(page: Page): Promise<void> {
  await page.getByTestId("draw-bbox").click();
  const box = await page.getByTestId("map").boundingBox();
  if (!box) throw new Error("map canvas has no bounding box");
  await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.55, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId("stac-result").first()).toBeVisible({ timeout: 60_000 });
}

/** Expand the console pane and return its log. */
async function consoleLog(page: Page) {
  const consolePane = page.getByTestId("console");
  await expect(consolePane).toBeVisible();
  if (!(await consolePane.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  return consolePane.locator("pre");
}

test.describe("gallery examples run (#83)", () => {
  test("01 — COG windows → NDVI → a layer", async ({ page }) => {
    test.setTimeout(300_000);
    const errors = collectErrors(page);
    await page.goto("/");

    await openExample(page, "01-star-chain");
    await drawAoi(page);
    await page.getByTestId("stac-result").first().click();

    await page.getByTestId("run-button").click();
    const layer = page
      .getByTestId("layer-item")
      .filter({ hasText: "NDVI" })
      .filter({ has: page.locator('[data-provenance="local"]') });
    await expect(layer.first()).toBeVisible({ timeout: 240_000 });
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("02 — raster math in the wasm kernel", async ({ page }) => {
    test.setTimeout(300_000);
    const errors = collectErrors(page);
    await page.goto("/");

    await openExample(page, "02-kernel-raster-math");
    await drawAoi(page);
    await page.getByTestId("stac-result").first().click();

    await page.getByTestId("run-button").click();
    const layer = page.getByTestId("layer-item").filter({ hasText: "NDVI (kernel)" });
    await expect(layer.first()).toBeVisible({ timeout: 240_000 });
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("03 — the CDSE job says what it needs, without a token", async ({ page }) => {
    // No network to CDSE: without a token the example must stop with the
    // sentence the docs promise, not a stack trace.
    const errors = collectErrors(page);
    await page.goto("/");

    await openExample(page, "03-openeo-job");
    await page.getByTestId("run-button").click();

    // The first thing the script does is connect(); without a token that is
    // an immediate OPONEO_AUTH error, reported on the run bar with the hint.
    await expect(page.getByTestId("run-error")).toContainText(/token/i, { timeout: 120_000 });
    // A missing token is a *user* state, not a page defect: the app must not
    // have thrown anything on the way to saying so.
    expect(errors).toEqual([]);
  });

  test("04 — run your own plugin", async ({ page }) => {
    test.setTimeout(300_000);
    const errors = collectErrors(page);
    await page.goto("/");

    // The example's own instruction: add a plugin first.
    await page.getByText("Add .wasm", { exact: true }).click();
    await page.getByTestId("plugin-input").setInputFiles({
      name: "template.wasm",
      mimeType: "application/wasm",
      buffer: await (async () => {
        const { readFileSync } = await import("node:fs");
        return readFileSync(
          new URL("../examples/plugin-template/cwgp-plugin.wasm", import.meta.url),
        );
      })(),
    });
    await expect(page.getByTestId("plugin-list")).toContainText("cwgp-plugin@0.1.0");

    await openExample(page, "04-plugin");
    await page.getByTestId("run-button").click();

    const log = await consoleLog(page);
    await expect(log).toContainText("cwgp-plugin: exit 0", { timeout: 180_000 });
    await expect(log).toContainText("out.txt: 12 bytes");
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
