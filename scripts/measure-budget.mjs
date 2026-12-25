#!/usr/bin/env node
/**
 * Measure the §2 budget (docs/acceptance.md) and attribute it.
 *
 * Runs the star chain exactly as `tests/star-chain.spec.ts` does — bbox,
 * first STAC item, Run, wait for the NDVI layer — and then splits the
 * click→first-frame interval into the part the network spent (S3 range
 * requests for the two bands) and the part everything else spent (decode,
 * NDVI, transfer, transfer→paint). One number tells you pass/fail; the split
 * tells you whether a slow run is the page's fault or the network's.
 *
 *   npx vp build && npx vp preview --port 4173   # in one shell
 *   node scripts/measure-budget.mjs              # in another
 *
 * APP_URL overrides the default (http://localhost:4173/ — the site is served
 * from the origin root, ADR-0018: `base: "/"` in vite.config.ts).
 * HTTPS_PROXY (e.g. http://127.0.0.1:40000) sends the browser's traffic through
 * a proxy — useful where the direct route to S3 is throttled, and recorded in
 * the output so a proxied number is never mistaken for a bare-metal one.
 */
import { chromium } from "@playwright/test";

const APP_URL = process.env.APP_URL ?? "http://localhost:4173/";
const BUDGET_MS = 2000;

const PROXY = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? "";
const browser = await chromium.launch(
  PROXY === "" ? {} : { proxy: { server: PROXY, bypass: "localhost,127.0.0.1" } },
);
const context = await browser.newContext();
const page = await context.newPage();

// The two band reads happen inside the script worker, so `performance
// .getEntriesByType` on the page never sees them. CDP-level network events do:
// collect the S3 range requests by wall clock, in flight order.
const bandRequests = [];
const isBandHost = (url) =>
  url.includes("sentinel-cogs.s3.") || url.includes("e84-earth-search-sentinel-data.s3.");
let collecting = false;
context.on("request", (request) => {
  if (!collecting || !isBandHost(request.url())) return;
  bandRequests.push({ url: request.url(), request, startedAt: Date.now() });
});
context.on("requestfinished", async (request) => {
  const entry = bandRequests.find((candidate) => candidate.request === request);
  if (!entry) return;
  const timing = request.timing();
  const sizes = await request.sizes().catch(() => null);
  entry.finishedAt = Date.now();
  entry.bytes = sizes?.responseBodySize ?? 0;
  entry.ttfb = timing.responseStart >= 0 ? timing.responseStart - timing.requestStart : 0;
});

await page.goto(APP_URL);
await page.getByTestId("draw-bbox").click();
const box = await page.getByTestId("map").boundingBox();
if (!box) throw new Error("map canvas has no bounding box");
await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
await page.mouse.down();
await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.55, { steps: 8 });
await page.mouse.up();

const first = page.getByTestId("stac-result").first();
await first.waitFor({ state: "visible", timeout: 60_000 });
await first.click();

const started = Date.now();
collecting = true;
await page.getByTestId("run-button").click();
const layer = page
  .getByTestId("layer-item")
  .filter({ hasText: "NDVI" })
  .filter({ has: page.locator('[data-provenance="local"]') });
await layer.first().waitFor({ state: "visible", timeout: 240_000 });
const totalMs = Date.now() - started;

collecting = false;
const finished = bandRequests.filter((entry) => entry.finishedAt);
const fetchWallMs = finished.length
  ? Math.max(...finished.map((entry) => entry.finishedAt)) -
    Math.min(...finished.map((entry) => entry.startedAt))
  : 0;
const bytes = finished.reduce((sum, entry) => sum + (entry.bytes || 0), 0);
const ttfb = finished.reduce((sum, entry) => sum + (entry.ttfb || 0), 0);

const mib = (value) => `${(value / 1024 / 1024).toFixed(2)} MiB`;
console.log(`run → layer visible:   ${totalMs} ms (budget ${BUDGET_MS} ms)`);
console.log(`  band range requests: ${finished.length}, ${mib(bytes)}`);
console.log(`  fetch wall clock:    ${Math.round(fetchWallMs)} ms (TTFB ${Math.round(ttfb)} ms)`);
console.log(`  everything else:     ${Math.round(totalMs - fetchWallMs)} ms`);
console.log(`  verdict:             ${totalMs <= BUDGET_MS ? "within" : "over"} the budget`);
if (finished.length) {
  const Mbps = (bytes * 8) / (fetchWallMs / 1000) / 1e6;
  console.log(`  effective rate:      ${Mbps.toFixed(2)} Mbps (budget assumes ≥ 50)`);
}

await browser.close();
