import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

// Explorer form errors belong to the field that owns them, and a clamped number
// must be visible in the input the user is looking at (run-rail.md §2.5). Both
// are properties of the rendered form, so they are asserted where they exist.

test("a backwards date range is one message beside both dates, and focus lands on the first", async ({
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

  // One element, not one per date: a screen reader reads the sentence once.
  await expect(page.getByTestId("explorer-date-error")).toHaveCount(1);
  await expect(page.getByTestId("explorer-date-error")).toHaveText(message);

  // Both dates describe themselves with the shared message; the alert is not
  // where a date error lives.
  await expect(from).toHaveAttribute("aria-describedby", "explorer-date-error");
  await expect(to).toHaveAttribute("aria-describedby", "explorer-date-error");
  await expect(from).toHaveAttribute("aria-invalid", "true");
  await expect(to).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByTestId("explorer-error")).toHaveCount(0);

  // Focus goes to the first invalid field, so a screen reader reads the message.
  await expect(from).toBeFocused();

  expect(consoleErrors).toEqual([]);
});

test("editing either date clears the error immediately, not at the next submit", async ({
  page,
}) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  const from = page.getByTestId("explorer-from");
  const to = page.getByTestId("explorer-to");
  await from.fill("2024-12-31");
  await to.fill("2024-01-01");
  await page.getByTestId("explorer-search").click();
  await expect(page.getByTestId("explorer-date-error")).toBeVisible();

  // The value is now valid, so the message and the invalid state go at once.
  await from.fill("2024-01-01");
  await expect(page.getByTestId("explorer-date-error")).toHaveCount(0);
  await expect(from).not.toHaveAttribute("aria-invalid");
  await expect(to).not.toHaveAttribute("aria-invalid");
  await expect(from).not.toHaveAttribute("aria-describedby");
  await expect(to).not.toHaveAttribute("aria-describedby");

  expect(consoleErrors).toEqual([]);
});

test("a field error does not hide the still-true missing-AOI alert", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  const from = page.getByTestId("explorer-from");
  const to = page.getByTestId("explorer-to");

  // Backwards dates first: the form refuses before it looks at the AOI.
  await from.fill("2024-12-31");
  await to.fill("2024-01-01");
  await page.getByTestId("explorer-search").click();
  await expect(page.getByTestId("explorer-date-error")).toBeVisible();
  await expect(page.getByTestId("explorer-error")).toHaveCount(0);

  // Fix the dates and submit: now the missing box is what stops the search.
  await from.fill("2024-01-01");
  await page.getByTestId("explorer-search").click();
  await expect(page.getByTestId("explorer-error")).toContainText("Draw a box");

  // Break the dates again: the date message appears, and the AOI alert stays
  // because no box exists — it is still the reason no search can run.
  await from.fill("2024-12-31");
  await page.getByTestId("explorer-search").click();
  await expect(page.getByTestId("explorer-date-error")).toBeVisible();
  await expect(page.getByTestId("explorer-error")).toContainText("Draw a box");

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

// #74: the search controls are real controls — a preset writes both dates, and
// a sort choice is visible and retained (the generated script carries it).
test("a quick date range fills both dates, and the sort stays chosen", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.goto("/");

  await page.getByTestId("explorer-preset-30d").click();
  const from = page.getByTestId("explorer-from");
  const to = page.getByTestId("explorer-to");
  await expect(from).not.toHaveValue("");
  await expect(to).not.toHaveValue("");
  // A preset is a complete range: no date error can survive it.
  await expect(page.getByTestId("explorer-date-error")).toHaveCount(0);

  const sort = page.getByTestId("explorer-sort");
  await expect(sort).toHaveValue("cloud");
  await sort.selectOption("date-desc");
  await expect(sort).toHaveValue("date-desc");

  // Paging is honest about having nothing to page: no search has run yet.
  await expect(page.getByTestId("explorer-next")).toBeDisabled();

  expect(consoleErrors).toEqual([]);
});
