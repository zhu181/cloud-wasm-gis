// Throwaway evidence script for #10. Requires the dev server already running:
//   pnpm dev
// then:
//   node spike/byte-to-layer/screenshot.mjs [SCL|B01] [SCL B01 ...]
// Writes PNG + timings JSON under spike/byte-to-layer/evidence/.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "evidence");
mkdirSync(outDir, { recursive: true });

const keys = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["SCL"];
const BASE =
  process.env.SPIKE_URL ?? "http://localhost:5173/cloud-wasm-gis/spike/byte-to-layer/index.html";

const browser = await chromium.launch();
const results = {};
for (const key of keys) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("console", (msg) => {
    if (msg.text().startsWith("SPIKE_RESULT"))
      results[key] = JSON.parse(msg.text().replace("SPIKE_RESULT ", ""));
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${BASE}?cog=${key}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__spikeReady === true, undefined, {
    timeout: 120_000,
  });
  const file = join(outDir, `render-${key.toLowerCase()}.png`);
  await page.screenshot({ path: file });
  const heap = await page.evaluate(() => performance.memory?.usedJSHeapSize);
  console.log(`OK ${key} -> ${file}`);
  console.log(`   pageerror: ${errors.length ? errors.join("; ") : "none"}`);
  console.log(
    `   heap at screenshot: ${heap === undefined ? "n/a" : (heap / 1048576).toFixed(1)} MiB`,
  );
  results[key] = { ...(results[key] ?? {}), heapAtScreenshot: heap, pageErrors: errors };
  await page.close();
}
await browser.close();
const fs = await import("node:fs");
fs.writeFileSync(join(outDir, "timings.json"), JSON.stringify(results, null, 2));
console.log(`timings -> ${join(outDir, "timings.json")}`);
