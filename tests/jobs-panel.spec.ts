// #80: the Jobs panel shows where each remembered job stands, within CDSE's
// limits. ADR-0015 still owns the id (memory of the id, nothing else), so the
// status shown here is this session's observation, not stored state.
//
// The panel polls the real CDSE origin; every test intercepts it so the suite
// never touches Copernicus. A pasted token is a JWT with a far-future `exp`
// (the login panel refuses an expired one before it reaches the poller).

import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

const JOBS_KEY = "cloud-wasm-gis.jobs";
const JOB_URL = /openeo\.dataspace\.copernicus\.eu\/openeo\/1\.2\/jobs\//;
const ME_URL = /openeo\.dataspace\.copernicus\.eu\/openeo\/1\.2\/me$/;

/** A parseable, unexpired JWT — the poller only checks `exp` (src/token.ts). */
function liveToken(): string {
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `eyJhbGciOiJSUzI1NiJ9.${payload.replace(/=+$/, "")}.sig`;
}

/** Runs inside the page before any script: module-scope names are not visible
 *  there, so the key and the shape are spelled out. */
function seedJob(id: string): void {
  (globalThis as unknown as { localStorage: Storage }).localStorage.setItem(
    "cloud-wasm-gis.jobs",
    JSON.stringify([
      { id, title: "NDVI over the drawn AOI", submittedAt: new Date().toISOString() },
    ]),
  );
}

async function pasteToken(page: import("@playwright/test").Page, token: string): Promise<void> {
  await page.getByText("Paste a token instead").click();
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", { name: "Use token" }).click();
  await expect(page.getByTestId("login-error")).toHaveCount(0);
}

test("with no token the panel says what it needs instead of polling", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  let jobRequests = 0;
  page.on("request", (request) => {
    if (JOB_URL.test(request.url())) jobRequests += 1;
  });
  await page.addInitScript(seedJob, "j-0001");

  await page.goto("/");

  const panel = page.getByTestId("job-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("jobs-token-state")).toContainText(
    "CDSE Jobs need a token or the optional backend",
  );
  await expect(panel.getByTestId("job-status")).toHaveCount(0);

  // The floor interval is 15 s; waiting well past it proves nothing is asked.
  await page.waitForTimeout(1000);
  expect(jobRequests).toBe(0);
  expect(consoleErrors).toEqual([]);
});

test("a pasted token makes the panel show the job's status and credits", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.route(JOB_URL, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "running" }),
    }),
  );
  await page.route(ME_URL, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ budget: 2000 }),
    }),
  );
  await page.addInitScript(seedJob, "j-0002");

  await page.goto("/");
  await pasteToken(page, liveToken());

  const panel = page.getByTestId("job-panel");
  await expect(panel.getByTestId("job-status")).toHaveAttribute("data-status", "running");
  await expect(panel.getByTestId("job-status")).toHaveText("running");
  await expect(panel.getByTestId("job-credits")).toContainText("2,000");
  await expect(panel.getByTestId("jobs-token-state")).toHaveCount(0);

  // ADR-0015: the stored entry is still the id and nothing else.
  const stored = await page.evaluate(
    (key) => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem(key),
    JOBS_KEY,
  );
  const entries = JSON.parse(stored ?? "[]") as Record<string, unknown>[];
  expect(entries[0]).not.toHaveProperty("status");
  expect(consoleErrors).toEqual([]);
});

test("a 401 stops the poll and asks for a re-paste", async ({ page }) => {
  // The browser logs the deliberate 401 itself ("Failed to load resource"),
  // so this test asserts behaviour only — the console stays clean elsewhere.
  let jobRequests = 0;
  await page.route(JOB_URL, (route) => {
    jobRequests += 1;
    return route.fulfill({ status: 401, body: "expired" });
  });
  await page.addInitScript(seedJob, "j-0003");

  await page.goto("/");
  await pasteToken(page, liveToken());

  const panel = page.getByTestId("job-panel");
  await expect(panel.getByTestId("jobs-token-state")).toContainText("expired");
  const after = jobRequests;
  await page.waitForTimeout(1000);
  expect(jobRequests).toBe(after); // stopped, not retried
});
