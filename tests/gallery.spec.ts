// The example gallery end to end (#83): the shipped `.cwgp` files load through
// the real importer, on the real dev server, and land in the editor.
//
// gallery.test.ts already proves the files parse and match the catalogue. This
// spec covers what only the shipped app can show: the panel lists the
// examples, "Open" fetches the file over HTTP (a 404 in a broken deployment is
// what this catches), and the project notice reports the import.
import { expect, test } from "@playwright/test";

test("an example opens from the gallery into the editor", async ({ page }) => {
  await page.goto("/");

  const gallery = page.getByTestId("gallery-panel");
  await expect(gallery).toBeVisible();
  if (!(await gallery.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await gallery.locator("summary").click();
  }

  const list = page.getByTestId("gallery-list");
  await expect(list).toContainText("COG windows → NDVI → layer");
  await expect(list).toContainText("needs a CDSE token");
  await expect(list).toContainText("no account");

  await page.getByTestId("gallery-open-01-star-chain").click();

  // The import path's own notice: the file was read, not fetched-and-forgotten.
  await expect(page.getByTestId("project-notice")).toContainText("imported", { timeout: 15_000 });
  // The example's first line is its description — the editor shows the script.
  await expect(page.getByTestId("script-editor")).toContainText("COG windows → NDVI → layer");
});

test("an example survives a reload, like any imported project", async ({ page }) => {
  await page.goto("/");

  const gallery = page.getByTestId("gallery-panel");
  if (!(await gallery.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await gallery.locator("summary").click();
  }
  await page.getByTestId("gallery-open-04-plugin").click();
  await expect(page.getByTestId("project-notice")).toContainText("imported", { timeout: 15_000 });

  await page.reload();
  await expect(page.getByTestId("project-notice")).toContainText("restored project");
  await expect(page.getByTestId("script-editor")).toContainText(
    "your own wasm plugin, running locally",
  );
});
