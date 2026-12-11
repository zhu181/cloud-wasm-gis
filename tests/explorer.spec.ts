import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

// Explorer form errors belong to the field that owns them, and a clamped number
// must be visible in the input the user is looking at (run-rail.md §2.5). Both
// are properties of the rendered form, so they are asserted where they exist.

test("a backwards date range is owned by both dates, and focus lands on the first", async ({
  page,
}) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  await page.getByTestId("explorer-from").fill("2024-12-31");
  await page.getByTestId("explorer-to").fill("2024-01-01");
  await page.getByTestId("explorer-search").click();

  const from = page.getByTestId("explorer-from");
  const to = page.getByTestId("explorer-to");
  const message = "The start date is after the end date.";

  await expect(page.getByTestId("explorer-from-error")).toHaveText(message);
  await expect(page.getByTestId("explorer-to-error")).toHaveText(message);

  // Both dates describe themselves with the message; the alert is not where a
  // date error lives.
  await expect(from).toHaveAttribute("aria-describedby", "explorer-from-error");
  await expect(to).toHaveAttribute("aria-describedby", "explorer-to-error");
  await expect(from).toHaveAttribute("aria-invalid", "true");
  await expect(to).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByTestId("explorer-error")).toHaveCount(0);

  // Focus goes to the first invalid field, so a screen reader reads the message.
  await expect(from).toBeFocused();

  expect(consoleErrors).toEqual([]);
});

test("out-of-range values are corrected where the user can see them", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  const cloud = page.getByTestId("explorer-cloud");
  const limit = page.getByTestId("explorer-limit");
  await cloud.fill("150");
  await limit.fill("150");
  await page.getByTestId("explorer-search").click();

  // The 150 the user typed is now the 100 the app would search for.
  await expect(cloud).toHaveValue("100");
  await expect(limit).toHaveValue("100");
  await expect(cloud).not.toHaveAttribute("aria-invalid");
  // Clamping is not an error: the only alert is the missing box, unedited.
  await expect(page.getByTestId("explorer-error")).toContainText("Draw a box");

  // Clearing the cloud field is not a search for NaN: the default is written back.
  await cloud.fill("");
  await page.getByTestId("explorer-search").click();
  await expect(cloud).toHaveValue("60");

  // No AOI was drawn, so the form-level alert still explains why no search ran.
  await expect(page.getByTestId("explorer-error")).toContainText("Draw a box");

  expect(consoleErrors).toEqual([]);
});
