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
