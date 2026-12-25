import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

/**
 * ctx.run in a real browser (docs/ctx-api.md §5, M2 slice 1).
 *
 * The node test (tests/kernel.test.ts) loads the kernel bytes from disk and
 * covers the tool semantics. What it cannot cover is the shipping path: the
 * worker fetches both binaries from `public/vendor/geolibre-wasm-<version>/`
 * (the package's `exports` map hides them from the bundler), instantiates
 * them, and runs a guest guest tool over the wire. That is what this spec does.
 *
 * Both binaries are ~30 MiB uncompressed from the preview server, so the
 * budgets are generous and the assertions are on observed state, never sleeps.
 */

const TIMEOUT = 300_000;

async function runScript(page: import("@playwright/test").Page, script: string) {
  const editor = page.getByTestId("script-editor");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(script);
  await page.getByTestId("run-button").click();
  const consolePane = page.getByTestId("console");
  await expect(consolePane).toBeVisible();
  if (!(await consolePane.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  return consolePane.locator("pre");
}

// A 2x2 f32 COG, EPSG:4326, values 1..4 — built once with CogBuilder and
// inlined so the spec needs no fixture download and no network beyond the app.
const COG_BASE64 =
  "SUkqAHIAAABHREFMX1NUUlVDVFVSQUxfTUVUQURBVEFfU0laRT0wMDAxMDUgYnl0ZXMKTEFZT1VUPUNPRwpPVkVSVklFV19DT1VOVD0wCkNPTVBSRVNTSU9OPURFRkxBVEUKVElMRV9TSVpFPTUxMgoAEAAAAQQAAQAAAAIAAAABAQQAAQAAAAIAAAACAQMAAQAAACAAAAADAQMAAQAAAAgAAAAGAQMAAQAAAAEAAAAVAQMAAQAAAAEAAAAcAQMAAQAAAAEAAABCAQQAAQAAAAACAABDAQQAAQAAAAACAABEAQQAAQAAAKYBAABFAQQAAQAAABoEAABTAQMAAQAAAAMAAAAOgwwAAwAAADgBAACChAwABgAAAFABAACvhwMAEAAAAIABAACBpAIABgAAAKABAAAAAAAAexSuR+F6hD97FK5H4XqEPwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEEAAAAAAAABKQAAAAAAAAAAAAQABAAAAAwAABAAAAQACAAEEAAABAAEAAAgAAAEA5hAtOTk5OQB4nO3VQQEAIAwAoWvmoi26JfwJJag91QQAfGSm1v8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAzFxILAkA=";

test("the kernel boots in a worker and lists the allowlist", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);

  await page.goto("/");
  const log = await runScript(
    page,
    "const tools = await ctx.run.listTools();\n" +
      'ctx.log.info("toollist:" + tools.map((tool) => tool.id).join(","));\n',
  );

  // "analysis kernel ready" is the loader's own line: it only appears after
  // both wasm binaries were fetched AND instantiated in the worker.
  await expect(log).toContainText("analysis kernel ready", { timeout: 180_000 });
  await expect(log).toContainText(
    "toollist:raster_calculator,reproject_raster,extract_cog_subset,clip_raster_to_polygon,raster_summary_stats",
  );
  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a guest tool runs over the wire and answers on stdout", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);

  await page.goto("/");
  const log = await runScript(
    page,
    // The generic tool() surface (#76): manifest params in, argv + /work files
    // out. A wrong wasm would fail the guest call; a wrong harvest would be
    // empty. `output` is injected by the adapter (the manifest declares one).
    `const bin = atob("${COG_BASE64}");\n` +
      "const bytes = new Uint8Array(bin.length);\n" +
      "for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);\n" +
      'const result = await ctx.run.tool("raster_summary_stats", {\n' +
      "  input: bytes.buffer,\n" +
      "});\n" +
      'ctx.log.info("stats:" + result.stdout.join(""));\n',
  );

  // The guest prints one JSON object: { path, report } — the report is a JSON
  // *string*, so it is parsed rather than substring-matched. The numbers are
  // the test COG's (values 1..4: mean 2.5, max 4.0, 4 cells).
  await expect(log).toContainText('stats:{"path":', { timeout: 180_000 });
  const line = await log.evaluate((element) => element.textContent ?? "");
  const match = line.match(/stats:(\{.*\})/);
  expect(match, `no stats: line in ${line}`).not.toBeNull();
  const stdout = JSON.parse(match![1]!) as { path: string; report: string };
  expect(stdout.path).toBe("/work/raster_summary_stats.csv");
  expect(JSON.parse(stdout.report)).toMatchObject({ count: 4, mean: 2.5, max: 4.0 });
  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
