import { expect, test } from "@playwright/test";

test("the shell renders and stays quiet", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  await page.goto("/");

  await expect(page).toHaveTitle("Cloud WASM GIS");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cloud WASM GIS");
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await expect(page.getByText("Star chain")).toBeVisible();

  expect(consoleErrors).toEqual([]);
});

// The no-backend invariant (ADR-0011 / #16): with no config.json, only the paste
// box is offered and discovery degrades silently (a warn is fine, an error is not).
test("with no backend configured, only the paste box is offered", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  await page.goto("/");

  // The paste box is collapsed by default; open it, then assert what's inside.
  await page.getByText("Paste a token instead").click();
  await expect(page.getByRole("button", { name: "Use token" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Log in with Copernicus" })).toHaveCount(0);
  await expect(page.getByTestId("login-error")).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
});
