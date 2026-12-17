import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

test("the shell renders and stays quiet", async ({ page }) => {
  const consoleErrors = collectErrors(page);

  await page.goto("/");

  await expect(page).toHaveTitle("Cloud WASM GIS");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cloud WASM GIS");
  await expect(page.getByTestId("header-links")).toBeVisible();
  // Closed by default: the nine reference links stay out of the a11y tree
  // (tests/header.spec.ts opens it and counts them).
  await expect(page.getByTestId("references")).not.toHaveAttribute("open");

  expect(consoleErrors).toEqual([]);
});

// The no-backend invariant (ADR-0011 / #16): with no config.json, only the paste
// box is offered and discovery degrades silently (a warn is fine, an error is not).
//
// The 404 is stubbed rather than left to the absence of the file: an untracked
// `public/config.json` (§4) makes the dev server answer 200, and the test would
// then "pass" only because discovery had not finished yet — it did exactly that
// on 2026-12-09 while a deployed backend was configured.
test("with no backend configured, only the paste box is offered", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));

  await page.goto("/");

  // The paste box is collapsed by default; open it, then assert what's inside.
  await page.getByText("Paste a token instead").click();
  await expect(page.getByRole("button", { name: "Use token" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Log in with Copernicus" })).toHaveCount(0);
  await expect(page.getByTestId("login-error")).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
});

// The other half of ADR-0011's rule: a configured backend adds the broker button
// and never hides the paste box. Stubbed here so CI proves the wiring without a
// deployment; the deployed backend itself is in docs/acceptance.md §5.
test("with a backend configured, the broker appears and the paste box stays", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.route("**/config.json", (route) =>
    route.fulfill({ status: 200, json: { backendUrl: "http://backend.test" } }),
  );
  await page.route("http://backend.test/api/health", (route) =>
    route.fulfill({ status: 200, json: { version: 1 } }),
  );

  await page.goto("/");

  await expect(page.getByRole("button", { name: "Log in with Copernicus" })).toBeVisible();
  await expect(page.getByText("Paste a token instead")).toBeVisible();
  expect(consoleErrors).toEqual([]);
});

test("a configured backend that is broken keeps the paste box, warns once, offers no broker", async ({
  page,
}) => {
  const warns: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "warning") warns.push(msg.text());
  });
  const consoleErrors = collectErrors(page);
  await page.route("**/config.json", (route) =>
    route.fulfill({ status: 200, json: { backendUrl: "http://backend.test" } }),
  );
  await page.route("http://backend.test/api/health", (route) =>
    route.fulfill({ status: 500, body: "boom" }),
  );

  await page.goto("/");

  await expect(page.getByText("Paste a token instead")).toBeVisible();
  await expect(page.getByRole("button", { name: "Log in with Copernicus" })).toHaveCount(0);
  await expect.poll(() => warns.filter((w) => w.includes("[thin-backend]")).length).toBe(1);
  expect(warns.find((w) => w.includes("[thin-backend]"))).toContain("health probe returned 500");
  // The browser logs the 500 itself and the page cannot suppress that; what it
  // must not do is log anything of its own.
  expect(
    consoleErrors.every((line) => line.includes("Failed to load resource") && line.includes("500")),
  ).toBe(true);
});

// The basemap must be reachable from mainland China without a key, which rules
// out Tianditu (key) and leaves AMap by default — with its GCJ-02 offset stated
// rather than hidden (docs/adr/0013-basemap.md).
test("the basemap defaults to AMap and discloses its datum offset", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  const select = page.getByTestId("basemap");
  await expect(select).toHaveValue("amap");
  await expect(page.getByTestId("basemap-warning")).toContainText("GCJ-02");

  // Switching to a WGS84 basemap drops the warning and survives a reload.
  await select.selectOption("osm");
  await expect(page.getByTestId("basemap-warning")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("basemap")).toHaveValue("osm");

  expect(consoleErrors).toEqual([]);
});

// The Explorer is a form over the same search the sample script runs: with no
// box drawn it says so instead of searching the whole world.
test("the explorer explains why it cannot search without an AOI", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  await expect(page.getByTestId("explorer-aoi")).toContainText("No box drawn");
  await page.getByRole("button", { name: "Search scenes" }).click();
  await expect(page.getByTestId("explorer-error")).toContainText("Draw a box");

  expect(consoleErrors).toEqual([]);
});

// The collection browser fetches listings straight from the page (both
// catalogues answer CORS `*`). Stubbed here so CI proves the wiring and the
// filter without depending on two third parties; picking an id must change
// what the Explorer's script will ask for.
test("the collection browser lists, filters, and a pick becomes the search", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.route("**/v1/collections", (route) =>
    route.fulfill({
      json: {
        collections: [
          { id: "sentinel-2-l2a", title: "Sentinel-2 L2A", description: "10 m optical" },
          { id: "landsat-c2-l2", title: "Landsat C2 L2", description: "30 m optical" },
        ],
      },
    }),
  );
  await page.route("**/openeo/1.2/collections", (route) =>
    route.fulfill({ json: { collections: [{ id: "SENTINEL_2_L2A", title: "S2 L2A" }] } }),
  );

  await page.goto("/");
  await page.getByText("Browse collections").click();

  await expect(page.getByTestId("collections-tab-stac")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("collection")).toHaveCount(2);

  await page.getByTestId("collections-filter").fill("landsat");
  await expect(page.getByTestId("collection")).toHaveCount(1);
  await page.getByTestId("collection").click();
  await expect(page.getByTestId("explorer-collection")).toContainText("landsat-c2-l2");

  await page.getByTestId("collections-tab-openeo").click();
  await expect(page.getByTestId("collection")).toHaveCount(1);
  await expect(page.getByTestId("collection")).toHaveAttribute(
    "data-collection-id",
    "SENTINEL_2_L2A",
  );
  await page.getByTestId("collection").click();
  await expect(page.getByTestId("explorer-openeo-collection")).toContainText("SENTINEL_2_L2A");
  // Picking in one catalogue must not disturb the other's choice.
  await expect(page.getByTestId("explorer-collection")).toContainText("landsat-c2-l2");

  expect(consoleErrors).toEqual([]);
});

// ADR-0015: a submitted job's id survives the reload that kills its Worker, and
// resuming loads a script — visible, runnable, and never a second submit.
test("a remembered job survives a reload and resumes by id", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  // These specs compile without DOM lib types, so storage is reached through a cast.
  await page.addInitScript(() => {
    (globalThis as unknown as { localStorage: Storage }).localStorage.setItem(
      "cloud-wasm-gis.jobs",
      JSON.stringify([
        {
          id: "j-9f31",
          title: "NDVI over the drawn AOI",
          submittedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
        },
      ]),
    );
  });

  await page.goto("/");

  const panel = page.getByTestId("job-panel");
  await expect(panel).toBeVisible();
  const item = panel.getByTestId("job-item");
  await expect(item).toHaveAttribute("data-job-id", "j-9f31");
  await expect(item).toContainText("NDVI over the drawn AOI");
  await expect(item).toContainText("12 min ago");

  await panel.getByTestId("job-resume").click();
  await expect(page.getByTestId("script-editor")).toContainText("Resuming job j-9f31");

  await panel.getByTestId("job-forget").click();
  await expect(panel).toHaveCount(0);
  const stored = await page.evaluate(() =>
    (globalThis as unknown as { localStorage: Storage }).localStorage.getItem(
      "cloud-wasm-gis.jobs",
    ),
  );
  expect(stored).toBe("[]");

  expect(consoleErrors).toEqual([]);
});
