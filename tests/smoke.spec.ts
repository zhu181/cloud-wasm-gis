import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

test("the shell renders and stays quiet", async ({ page }) => {
  const consoleErrors = collectErrors(page);

  await page.goto("/");

  await expect(page).toHaveTitle("Cloud WASM GIS");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cloud WASM GIS");
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await expect(page.getByText("Star chain")).toBeVisible();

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
