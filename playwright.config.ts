import { defineConfig, devices } from "@playwright/test";

// Mirrors `base` in vite.config.ts so the dev server, the preview server, and the deployed site
// all agree on the path.
const BASE_PATH = "/";

// The suite runs against `vp preview` after a build, so it exercises the artifact
// that actually ships to Cloudflare — dev has no CSP, so a production-only
// CSP/connect-src failure was invisible locally (commit fed6864). Set
// PLAYWRIGHT_DEV=1 to run against `vp dev` instead (fast reload, no CSP).
const DEV = process.env.PLAYWRIGHT_DEV === "1";
const PORT = DEV ? 5173 : 4173;
const APP_URL = `http://localhost:${PORT}${BASE_PATH}`;

// Optional egress proxy (HTTPS_PROXY=http://127.0.0.1:40000), for machines
// whose direct route to S3 is throttled. Localhost stays direct so the
// webServer and the page URL are unaffected.
const PROXY = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? "";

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
    ...(PROXY === "" ? {} : { proxy: { server: PROXY, bypass: "localhost,127.0.0.1" } }),
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: DEV
      ? `npm run dev -- --port ${PORT} --strictPort`
      : `npm run preview -- --port ${PORT} --strictPort`,
    url: APP_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
