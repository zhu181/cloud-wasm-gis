import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import { setScript } from "./helpers/script.ts";

/**
 * ctx.plugin in a real browser (docs/ctx-api.md §5, M2 slice 2).
 *
 * plugin.test.ts already proves the WASI host against real wasm. This spec
 * covers what only the shipped app can show: the upload gets from the file
 * input across the worker boundary (a transferred ArrayBuffer), the worker
 * keeps it for the run, and a trap comes back as a result — the app stays
 * alive instead of taking the worker down with it.
 *
 * The upload is a byte-exact empty wasm module rather than a 24 MB one: it
 * exercises the whole path in milliseconds, and its missing `_start` is the
 * documented trap case.
 */

const TIMEOUT = 300_000;
const EMPTY_MODULE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

test("an uploaded plugin runs, and its trap is reported as a result", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);

  await page.goto("/");

  await page.getByTestId("plugin-input").setInputFiles({
    name: "empty.wasm",
    mimeType: "application/wasm",
    buffer: EMPTY_MODULE,
  });
  await expect(page.getByTestId("plugin-list")).toContainText("empty.wasm");

  await setScript(
    page,
    'const result = await ctx.plugin.run("empty.wasm", { tool: "anything" });\n' +
      'ctx.log.info("trap:" + result.trap + " code:" + result.code);\n',
  );
  await page.getByTestId("run-button").click();

  const consolePane = page.getByTestId("console");
  await expect(consolePane).toBeVisible();
  if (!(await consolePane.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  const log = consolePane.locator("pre");

  await expect(log).toContainText("trap:", { timeout: 180_000 });
  await expect(log).toContainText("code:-1");
  await expect(log).toContainText("run finished");
  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});

/**
 * #81: the shipped starter template must actually run. This is the authoring
 * loop's proof — a module built by `examples/plugin-template/build.sh`, added
 * through the panel, named by its own `cwgp` section (not its filename), and
 * returning files the script can read. If this test fails, the guide's first
 * step is a lie.
 */
test("the shipped starter template runs, names itself, and returns files", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);

  await page.goto("/");

  const template = readFileSync(
    new URL("../examples/plugin-template/cwgp-plugin.wasm", import.meta.url),
  );
  // The panel is collapsed by default (#81's disclosure): open it to upload.
  await page.getByText("Add .wasm", { exact: true }).click();
  await page.getByTestId("plugin-input").setInputFiles({
    name: "whatever-i-typed.wasm",
    mimeType: "application/wasm",
    buffer: template,
  });

  // Named by the binary, not the file: name@version from the cwgp section.
  const list = page.getByTestId("plugin-list");
  await expect(list).toContainText("cwgp-plugin@0.1.0");
  await expect(list).toContainText("named by the binary");
  await expect(list).not.toContainText("whatever-i-typed");

  await setScript(
    page,
    'const result = await ctx.plugin.run("cwgp-plugin", { tool: "echo", args: ["hello", "plugin"] });\n' +
      'const out = new TextDecoder().decode(result.files["out.txt"]);\n' +
      'ctx.log.info("code:" + result.code + " out:" + out);\n',
  );
  await page.getByTestId("run-button").click();

  const consolePane = page.getByTestId("console");
  await expect(consolePane).toBeVisible();
  if (!(await consolePane.evaluate((element) => (element as unknown as { open: boolean }).open))) {
    await consolePane.locator("summary").click();
  }
  const log = consolePane.locator("pre");

  await expect(log).toContainText("code:0 out:hello plugin", { timeout: 180_000 });
  await expect(log).toContainText("run finished");
  await expect(page.getByTestId("run-error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
