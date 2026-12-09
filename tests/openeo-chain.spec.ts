// The M3 chain end to end (docs/acceptance.md §4 items 1-4): paste a real
// token, submit an openEO batch job on CDSE, watch it finish, read the result
// bytes and paint them. It spends the account holder's credits and waits on a
// server-side queue, so it only runs when a token is supplied:
//
//   OPENEO_ACCESS_TOKEN=$(cat token.txt) npm run test:e2e -- tests/openeo-chain.spec.ts
//
// Everything either side of the job (token guard, striped GTiff decode, result
// byte route) is covered hermetically by tests/login.spec.ts,
// tests/raster-plain-geotiff.test.ts and tests/openeo.test.ts. This spec exists
// to prove the whole chain against the real backend, occasionally, on purpose.

import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

const token = process.env.OPENEO_ACCESS_TOKEN ?? "";
const describe = token === "" ? test.describe.skip : test.describe;

describe("openEO chain (M3, needs OPENEO_ACCESS_TOKEN)", () => {
  test("paste → submit → finish → result bytes → layer", async ({ page }) => {
    test.setTimeout(30 * 60_000);
    const errors = collectErrors(page);

    await page.goto("/");

    // A small AOI, so the job is cheap and finishes quickly.
    await page.getByTestId("draw-bbox").click();
    const map = page.getByTestId("map");
    const box = await map.boundingBox();
    if (!box) throw new Error("map canvas has no bounding box");
    await page.mouse.move(box.x + box.width * 0.47, box.y + box.height * 0.47);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.51, box.y + box.height * 0.51, { steps: 6 });
    await page.mouse.up();

    // §4 item 2 — the login bridge.
    await page.getByText("Paste a token instead").click();
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", { name: "Use token" }).click();
    await expect(page.getByTestId("connected-note")).toBeVisible();

    // §4 items 1 and 3 — submit, monitor, read the result.
    await page.getByTestId("load-openeo-sample").click();
    const started = Date.now();
    await page.getByTestId("run-button").click();

    const consolePane = page.getByTestId("console");
    await expect(consolePane).toBeVisible({ timeout: 180_000 });
    if (
      !(await consolePane.evaluate((element) => (element as unknown as { open: boolean }).open))
    ) {
      await consolePane.locator("summary").click();
    }
    const log = consolePane.locator("pre");

    // The job id appears as soon as submit returns; keep it for the record even
    // if a later stage fails.
    await expect(log).toContainText(/job [0-9a-z-]+:/i, { timeout: 180_000 });
    const jobLine = await log.textContent();
    const jobId = /job ([0-9a-z-]+):/i.exec(jobLine ?? "")?.[1] ?? "unknown";

    const layer = page.getByTestId("layer-item").filter({ hasText: "openEO NDVI" });
    await expect(layer.first()).toBeVisible({ timeout: 25 * 60_000 });
    await expect(page.getByTestId("run-error")).toHaveCount(0);

    const elapsed = Math.round((Date.now() - started) / 1000);
    // eslint-disable-next-line no-console
    console.log(`[openeo-chain] job ${jobId} finished, layer visible after ${elapsed} s`);

    expect(errors).toEqual([]);
  });
});
