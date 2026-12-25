import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

/**
 * The header is the page's only outbound surface besides the login panel
 * (issue #53): the title, one proposition sentence, and GitHub / API /
 * References. The nine reference URLs are the README's `## References` list
 * byte for byte; `tests/references.test.ts` is what fails when the two drift.
 *
 * The popover is a closed `<details>`: closed keeps its links out of the
 * a11y tree (and out of the unscoped listitem counts other specs may take),
 * so "closed until clicked" is asserted on roles, not just on markup.
 */
const GITHUB = "https://github.com/zhu181/cloud-wasm-gis";
const API = "https://github.com/zhu181/cloud-wasm-gis/blob/main/docs/ctx-api.md";

const REFERENCES = [
  "https://stacspec.org/",
  "https://cogeo.org/",
  "https://api.openeo.org/1.2.0/",
  "https://webmachinelearning.github.io/webmcp/",
  "https://element84.com/earth-search/",
  "https://dataspace.copernicus.eu/",
  "https://maplibre.org/maplibre-gl-js/docs/",
  "https://deck.gl/",
  "https://github.com/opengeos/geolibre-rust",
];

test("the header carries GitHub, API and a closed References popover", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  // ADR-0020: the build names itself, so a bug report can say which one.
  await expect(page.getByTestId("app-version")).toHaveText(/^v\d+\.\d+\.\d+/);

  const header = page.getByTestId("header-links");
  await expect(header.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", GITHUB);
  await expect(header.getByRole("link", { name: "API" })).toHaveAttribute("href", API);
  await expect(header.getByRole("link")).toHaveCount(2);

  const references = page.getByTestId("references");
  await expect(references.getByText("References")).toBeVisible();
  await expect(references).not.toHaveAttribute("open");
  // Closed, the nine links are not exposed: no role, no click target.
  await expect(references.getByRole("link")).toHaveCount(0);

  expect(consoleErrors).toEqual([]);
});

test("opening References exposes the nine links, grouped as the README lists them", async ({
  page,
}) => {
  await page.goto("/");

  const references = page.getByTestId("references");
  await references.getByText("References").click();

  await expect(references).toHaveAttribute("open", "");
  await expect(references.getByText("Specs", { exact: true })).toBeVisible();
  await expect(references.getByText("Data", { exact: true })).toBeVisible();
  await expect(references.getByText("Software", { exact: true })).toBeVisible();

  const links = references.getByRole("link");
  await expect(links).toHaveCount(REFERENCES.length);
  for (const [index, href] of REFERENCES.entries()) {
    await expect(links.nth(index)).toHaveAttribute("href", href);
    await expect(links.nth(index)).toHaveAttribute("target", "_blank");
    await expect(links.nth(index)).toHaveAttribute("rel", "noreferrer");
  }
});

test("the header fits a 375px phone, popover open or closed", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");

  const measure = () =>
    page.evaluate(() => {
      const browser = globalThis as unknown as {
        innerWidth: number;
        document: { documentElement: { scrollWidth: number } };
      };
      return {
        scrollWidth: browser.document.documentElement.scrollWidth,
        innerWidth: browser.innerWidth,
      };
    });

  const closed = await measure();
  expect(closed.scrollWidth, "the header overflows a 375px phone").toBeLessThanOrEqual(
    closed.innerWidth,
  );

  const header = await page.getByTestId("header-links").boundingBox();
  expect(header, "the header links have no bounding box").not.toBeNull();
  expect((header?.x ?? 0) + (header?.width ?? 0)).toBeLessThanOrEqual(closed.innerWidth);

  // The popover is absolutely positioned and bounded by the viewport, so
  // opening it must not widen the page either.
  await page.getByTestId("references").getByText("References").click();
  await expect(page.getByTestId("references")).toHaveAttribute("open", "");
  const opened = await measure();
  expect(opened.scrollWidth, "the open popover widens a 375px page").toBeLessThanOrEqual(
    opened.innerWidth,
  );
});
