import { expect, test } from "@playwright/test";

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
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/");

  await page.getByTestId("plugin-input").setInputFiles({
    name: "empty.wasm",
    mimeType: "application/wasm",
    buffer: EMPTY_MODULE,
  });
  await expect(page.getByTestId("plugin-list")).toContainText("empty.wasm");

  const editor = page.getByTestId("script-editor");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(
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
