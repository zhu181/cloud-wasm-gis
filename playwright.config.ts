import { defineConfig, devices } from "@playwright/test";

// Mirrors `base` in vite.config.ts so the dev server, the preview server, and the deployed site
// all agree on the path.
const BASE_PATH = "/cloud-wasm-gis/";

// Locally the smoke test runs against `vp dev` (fast reload). In CI it runs against `vp preview`
// after a build, so the test exercises the artifact that actually ships to Pages.
const PORT = process.env.CI ? 4173 : 5173;
const APP_URL = `http://localhost:${PORT}${BASE_PATH}`;

export default defineConfig({
  testDir: "tests",
  testMatch: "*.spec.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: APP_URL,
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: process.env.CI
      ? `npm run preview -- --port ${PORT} --strictPort`
      : `npm run dev -- --port ${PORT} --strictPort`,
    url: APP_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
