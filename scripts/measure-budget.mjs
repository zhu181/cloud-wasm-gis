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
 *
 *   node scripts/measure-budget.mjs --json                  # machine-readable
 *   node scripts/measure-budget.mjs --baseline budget/baseline.json
 *
 * `--json` prints one JSON object instead of the human report (CI reads it).
 * `--baseline <file>` compares against the committed baseline and exits 1 on a
 * regression of more than REGRESSION_PCT percent (#70: "a PR that regresses a
 * CI-measured budget by >20 % fails"). No baseline, no comparison: the first
 * run only prints the number for a human to commit.
 * HTTPS_PROXY (e.g. http://127.0.0.1:40000) sends the browser's traffic through
 * a proxy — useful where the direct route to S3 is throttled, and recorded in
 * the output so a proxied number is never mistaken for a bare-metal one.
 */
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const APP_URL = process.env.APP_URL ?? "http://localhost:4173/";
const BUDGET_MS = 2000;
/** A regression beyond this fails the run (#70). */
const REGRESSION_PCT = 20;

const args = process.argv.slice(2);
const JSON_OUT = args.includes("--json");
const baselineIndex = args.indexOf("--baseline");
const BASELINE_PATH = baselineIndex === -1 ? null : args[baselineIndex + 1];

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
const measurement = {
  url: APP_URL,
  measuredAt: new Date().toISOString(),
  totalMs,
  budgetMs: BUDGET_MS,
  bandRequests: finished.length,
  bandBytes: bytes,
  fetchWallMs: Math.round(fetchWallMs),
  ttfbMs: Math.round(ttfb),
  effectiveMbps: fetchWallMs ? Number(((bytes * 8) / (fetchWallMs / 1000) / 1e6).toFixed(2)) : 0,
  proxied: PROXY !== "",
  withinBudget: totalMs <= BUDGET_MS,
};

let regression = null;
// #70: the baseline lives in the repo, so resolve it against the repo root —
// not the cwd. `cd scripts && node measure-budget.mjs --baseline
// budget/baseline.json` used to look in scripts/budget/ and silently report
// "none", which reads exactly like "no baseline committed yet".
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const resolvedBaseline =
  BASELINE_PATH === null
    ? null
    : isAbsolute(BASELINE_PATH)
      ? BASELINE_PATH
      : resolve(REPO_ROOT, BASELINE_PATH);
if (resolvedBaseline !== null) {
  const { readFileSync } = await import("node:fs");
  let baseline = null;
  try {
    baseline = JSON.parse(readFileSync(resolvedBaseline, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (baseline?.totalMs) {
    const changePct = ((totalMs - baseline.totalMs) / baseline.totalMs) * 100;
    regression = { baselineMs: baseline.totalMs, changePct: Number(changePct.toFixed(1)) };
    measurement.regression = regression;
    if (changePct > REGRESSION_PCT) {
      console.error(
        `regression: ${totalMs} ms vs a ${baseline.totalMs} ms baseline (+${changePct.toFixed(1)} %), ` +
          `limit +${REGRESSION_PCT} %`,
      );
      if (JSON_OUT) console.log(JSON.stringify(measurement, null, 2));
      await browser.close();
      process.exit(1);
    }
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(measurement, null, 2));
} else {
  console.log(`run → layer visible:   ${totalMs} ms (budget ${BUDGET_MS} ms)`);
  console.log(`  band range requests: ${finished.length}, ${mib(bytes)}`);
  console.log(`  fetch wall clock:    ${Math.round(fetchWallMs)} ms (TTFB ${Math.round(ttfb)} ms)`);
  console.log(`  everything else:     ${Math.round(totalMs - fetchWallMs)} ms`);
  console.log(`  verdict:             ${totalMs <= BUDGET_MS ? "within" : "over"} the budget`);
  if (finished.length) {
    const Mbps = (bytes * 8) / (fetchWallMs / 1000) / 1e6;
    console.log(`  effective rate:      ${Mbps.toFixed(2)} Mbps (budget assumes ≥ 50)`);
  }
  if (regression !== null) {
    console.log(
      `  vs baseline:         ${regression.baselineMs} ms → ${totalMs} ms (${regression.changePct > 0 ? "+" : ""}${regression.changePct} %, limit +${REGRESSION_PCT} %)`,
    );
  } else if (BASELINE_PATH !== null) {
    console.log(
      `  vs baseline:         none at ${resolvedBaseline} — commit this run as the baseline`,
    );
  }
}

await browser.close();
