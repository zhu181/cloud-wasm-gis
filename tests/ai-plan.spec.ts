import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

/**
 * The Plan panel, end to end with no model (design/ai-tools.md §3, §7).
 *
 * What this spec is for: the gate is the page's job, and the page must stay
 * honest when there is nowhere to send a request. So the assertion is not
 * "a model answered" — it is "no model was asked, and the page said so".
 *
 * Network is stubbed on purpose:
 *   - `config.json` 404s → no backend → the gate's `not-configured` reason.
 *   - the STAC search returns an empty FeatureCollection: drawing a bbox
 *     usually fires a real Element84 search, and this spec is about the panel,
 *     not about egress. The draw still has to happen — a plan needs an area.
 */
test("with no proxy, Propose falls back to the local plan and says so", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
  await page.route("**/v1/search**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ type: "FeatureCollection", features: [] }),
    }),
  );

  await page.goto("/");

  // A plan needs an area: with no box, Propose refuses to be clickable.
  const propose = page.getByRole("button", { name: "Propose a plan" });
  await expect(propose).toBeDisabled();
  await expect(page.getByText("Draw a box on the map first — a plan needs an area.")).toBeVisible();

  await page.getByTestId("draw-bbox").click();
  const map = page.getByTestId("map");
  const box = await map.boundingBox();
  if (!box) throw new Error("map canvas has no bounding box");
  await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.55, { steps: 8 });
  await page.mouse.up();

  await expect(propose).toBeEnabled();
  await propose.click();

  // The verdict is a sentence, and the Diff tab is where the fallback is named.
  await expect(page.getByText(/No backend proxy is configured/)).toBeVisible();
  await expect(page.getByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Built locally — no model was asked.")).toBeVisible();
  await expect(page.getByRole("cell", { name: "extract_cog_subset" })).toBeVisible();

  // Source hands the reader a script they can keep: it is real code, not prose.
  await page.getByRole("tab", { name: "Source" }).click();
  const source = page.locator("#ai-source");
  await expect(source).toHaveValue(/await ctx\.run\("extract_cog_subset"/);
  await expect(source).toHaveValue(/return \{ plan: "Drawn area/);

  // Run states the provenance in one line before the button.
  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("written locally")).toBeVisible();

  expect(consoleErrors).toEqual([]);
});
