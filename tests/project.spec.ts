// The project model end to end (#78, #79): what the editor holds when the tab
// dies is what the page opens with after a reload, and a `.cwgp` file carries
// the same project between pages.
//
// These tests run against the real dev server and the real IndexedDB — no
// stubs — because the whole point is that the browser's own storage agrees
// with what the page wrote.
import { expect, test, type Page } from "@playwright/test";
import { projectZipMtime, writeProjectFile } from "../src/project/file.ts";
import { buildSnapshot } from "../src/project/schema.ts";

/** A `.cwgp` a *newer* build would write: one schemaVersion ahead, plus a
 *  field this build has never heard of (#84's read-only open). */
function newerProjectFile(): Buffer {
  const snapshot = buildSnapshot({
    script: "// saved by a newer build\nlet fromTheFuture = 42;",
    sample: false,
    aoi: null,
    basemap: "esri",
    layers: [],
    runs: [],
    jobs: [],
    tools: [],
    backend: null,
  });
  const newer = { ...snapshot, schemaVersion: 2, futureField: "this build cannot interpret it" };
  return Buffer.from(writeProjectFile(newer, new Map(), projectZipMtime()));
}

/** Replace the editor's text the way a user would (kernel.spec.ts's approach). */
async function editScript(page: Page, text: string): Promise<void> {
  const editor = page.getByTestId("script-editor");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(text);
}

test("the script survives a reload, and the notice says so", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("project-panel")).toBeVisible();

  await editScript(page, "// my own work\nlet x = 1;");

  // Autosave waits two seconds after the last edit; reload only after the
  // write has actually happened, or the page reopens on the sample.
  await page.waitForTimeout(2500);
  await page.reload();
  await expect(page.getByTestId("project-notice")).toContainText("restored project");
  await expect(page.getByTestId("script-editor")).toContainText("my own work");
});

test("a stale draft never replaces an existing project after a reload", async ({ page }) => {
  await page.goto("/");
  await editScript(page, "// the real work");
  await page.waitForTimeout(2500);

  // A second tab on the same origin shares the same IndexedDB: whichever
  // reloads second must open the project above, not its own boot sample.
  const second = await page.context().newPage();
  await second.goto("/");
  await expect(second.getByTestId("project-notice")).toContainText("restored project");
  await expect(second.getByTestId("script-editor")).toContainText("the real work");
  await second.close();
});

test("export produces a .cwgp download, and import restores it on a fresh page", async ({
  page,
}) => {
  await page.goto("/");
  await editScript(page, "// exported work");
  await page.waitForTimeout(2500);

  const download = page.waitForEvent("download");
  await page.getByTestId("export-project").click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.cwgp$/);
  const path = await file.path();

  // A fresh page (no stored project of its own) opens the file as its project.
  const second = await page.context().newPage();
  await second.goto("/");
  // Wipe the stored project so the import, not autosave, is what restores.
  await second.evaluate(() => indexedDB.deleteDatabase("cloud-wasm-gis"));
  await second.reload();
  await expect(second.getByTestId("project-panel")).toBeVisible();

  await second.getByTestId("import-project").setInputFiles(path!);
  await expect(second.getByTestId("project-notice")).toContainText("imported");
  await expect(second.getByTestId("script-editor")).toContainText("exported work");
  await second.close();
});

test("importing a non-project file fails with a sentence, not a crash", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-project").setInputFiles({
    name: "not-a-project.cwgp",
    mimeType: "application/zip",
    buffer: Buffer.from("hello"),
  });
  await expect(page.getByTestId("project-notice")).toContainText("not a zip archive");
});

test("a newer project opens read-only, and a reload does not lose it (#84)", async ({ page }) => {
  await page.goto("/");
  // Start from no stored project, so what appears is the import, not autosave.
  await page.evaluate(() => indexedDB.deleteDatabase("cloud-wasm-gis"));
  await page.reload();
  await expect(page.getByTestId("project-panel")).toBeVisible();

  await page.getByTestId("import-project").setInputFiles({
    name: "from-the-future.cwgp",
    mimeType: "application/zip",
    buffer: newerProjectFile(),
  });

  // The script is readable — the file opened instead of being refused.
  await expect(page.getByTestId("script-editor")).toContainText("saved by a newer build");
  await expect(page.getByTestId("project-notice")).toContainText("read-only");
  await expect(page.getByTestId("project-readonly")).toContainText("Autosave is off");

  // Nothing was written: a reload finds no stored project, so the page opens
  // on its sample rather than on a half-written copy of the newer file.
  await page.waitForTimeout(2500); // longer than the 2 s autosave debounce
  await page.reload();
  await expect(page.getByTestId("project-panel")).toBeVisible();
  // No stored project, so no restore notice — and not the newer file's either,
  // which would mean it had been autosaved.
  await expect(page.getByTestId("project-notice")).toHaveCount(0);
  await expect(page.getByTestId("project-readonly")).toHaveCount(0);
  // The editor is back on the sample, not on the read-only file.
  await expect(page.getByTestId("script-editor")).not.toContainText("saved by a newer build");
});
