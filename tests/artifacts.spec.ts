import { readFile } from "node:fs/promises";
import { expect, test, type Download, type Page } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import { COG_BASE64 } from "./helpers/cog.ts";
import { assertLayerPaints, projectBbox } from "./helpers/render.ts";

/**
 * Issue #36: artifacts are the layers' own bytes (ADR-0019).
 *
 * Every export is a real browser download, compared byte-for-byte with the
 * bytes the page retained — not with a re-render. The same registry feeds the
 * agent tools, so the download and get_artifact have to agree.
 */

interface ArtifactDescriptor {
  name: string;
  kind: "png" | "cog" | "stac-item" | "stac-items";
  mime: string;
  bytes: number;
  layerId?: string;
}

type ToolResult = {
  status?: string;
  error?: string;
  runId?: string;
  artifacts?: ArtifactDescriptor[];
  name?: string;
  mime?: string;
  bytes?: number;
  base64?: string;
};

interface BrowserUrl {
  url: string;
  type: string;
  size: number;
}

async function registerTools(page: Page) {
  await expect
    .poll(
      async () => {
        try {
          return await page.evaluate(async () => {
            const context = (
              globalThis as unknown as {
                document?: { modelContext?: { getTools(): Promise<{ name: string }[]> } };
              }
            ).document?.modelContext;
            return context === undefined ? 0 : (await context.getTools()).length;
          });
        } catch {
          return 0;
        }
      },
      { timeout: 30_000 },
    )
    .toBe(3);
}

async function callTool(page: Page, name: string, input: Record<string, unknown>) {
  return page.evaluate(
    async ({ name, input }) => {
      const context = (
        globalThis as unknown as {
          document?: {
            modelContext?: {
              getTools(): Promise<{ name: string }[]>;
              executeTool(tool: unknown, input?: Record<string, unknown>): Promise<unknown>;
            };
          };
        }
      ).document?.modelContext;
      if (context === undefined) throw new Error("no document.modelContext");
      const tool = (await context.getTools()).find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      const raw = await context.executeTool(tool, input);
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    },
    { name, input },
  ) as Promise<ToolResult>;
}

async function openPage(page: Page) {
  await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
  await page.goto("/");
  await registerTools(page);
}

async function downloadBytes(download: Download): Promise<Buffer> {
  const path = await download.path();
  if (path === null) throw new Error("the download has no path");
  return readFile(path);
}

async function railExportLines(page: Page): Promise<string[]> {
  const text =
    (await page.getByTestId("console").locator("pre").textContent({ timeout: 5_000 })) ?? "";
  return text.split("\n").filter((line) => line.startsWith("exported "));
}

interface CapturedLayer {
  runId: string;
  name: string;
  byteLength: number;
  bbox: [number, number, number, number];
  base64: string;
}

/**
 * Records the worker's own `layer` post on the main thread, before the app's
 * listener sees it. This is the independent copy the PNG equality test needs:
 * the page download and `get_artifact` both start from the same registry buffer.
 */
async function captureLayerPosts(page: Page): Promise<void> {
  await page.addInitScript(`
    (() => {
      globalThis.__layerPosts = [];
      const add = Worker.prototype.addEventListener;
      Worker.prototype.addEventListener = function (type, listener, options) {
        if (type !== "message") return add.call(this, type, listener, options);
        const wrapped = (event) => {
          const data = event.data;
          if (data && data.type === "layer" && data.payload && data.payload.kind === "png") {
            const bytes = new Uint8Array(data.payload.png);
            let binary = "";
            for (let i = 0; i < bytes.length; i += 0x8000) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            }
            globalThis.__layerPosts.push({
              runId: data.runId,
              name: data.name,
              byteLength: bytes.byteLength,
              bbox: data.payload.bbox,
              base64: btoa(binary),
            });
          }
          if (typeof listener === "function") listener.call(this, event);
          else listener.handleEvent(event);
        };
        return add.call(this, type, wrapped, options);
      };
    })();
  `);
}

const PNG_SCRIPT =
  'await ctx.map.addLayer("  NDVI / 2024 (final)! ", ' +
  "{ values: new Float64Array([0, 0.25, 0.5, 0.75]), width: 2, height: 2 }, " +
  '{ bbox: [-1, -1, 1, 1], palette: "gray" });';

test.describe("artifacts", () => {
  test("a PNG downloads the worker's encoded bytes, not a re-render", async ({ page }) => {
    test.setTimeout(180_000);
    const errors = collectErrors(page);
    await captureLayerPosts(page);
    await openPage(page);

    const run = await callTool(page, "run_script", { script: PNG_SCRIPT });
    expect(run.status).toBe("ok");
    const png = run.artifacts?.find((artifact) => artifact.kind === "png");
    expect(png).toBeDefined();
    const runId = run.runId ?? "";
    const name = `ndvi-2024-final-${runId.slice(0, 8)}`;
    expect(png?.name).toBe(name);
    expect(png?.mime).toBe("image/png");

    const row = page.getByTestId("layer-item").first();
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-name", "  NDVI / 2024 (final)! ");

    const fetched = await callTool(page, "get_artifact", { runId, name });
    const retained = Buffer.from(fetched.base64 ?? "", "base64");
    expect(retained.byteLength).toBe(png?.bytes);
    expect(retained.subarray(0, 8)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      row.getByTestId("download-png").click(),
    ]);
    expect(download.suggestedFilename()).toBe(`${name}.png`);
    const saved = await downloadBytes(download);
    const captured = await page.evaluate(
      () => (globalThis as unknown as { __layerPosts: CapturedLayer[] }).__layerPosts,
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]?.name).toBe("  NDVI / 2024 (final)! ");
    expect(captured[0]?.runId).toBe(runId);
    const posted = Buffer.from(captured[0]?.base64 ?? "", "base64");
    // Three independent copies must agree: the worker's post, the registry,
    // and the bytes the browser downloaded.
    expect(posted.byteLength).toBe(captured[0]?.byteLength);
    expect(posted.equals(retained)).toBe(true);
    expect(posted.equals(saved)).toBe(true);
    expect(saved.equals(retained)).toBe(true);
    // The IHDR chunk of the worker's payload: a 2x2 image.
    expect(posted.readUInt32BE(16)).toBe(2);
    expect(posted.readUInt32BE(20)).toBe(2);
    expect(captured[0]?.bbox).toEqual([-1, -1, 1, 1]);

    const exported = await railExportLines(page);
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatch(new RegExp(`^exported ${name}\\.png, \\d`));
    expect(errors).toEqual([]);
  });

  test("COGs download verbatim, and same-name layers get -2", async ({ page }) => {
    test.setTimeout(180_000);
    const errors = collectErrors(page);
    await openPage(page);

    const script =
      `const bin = atob("${COG_BASE64}");\n` +
      "const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));\n" +
      'await ctx.map.addLayer("SCL", bytes.slice().buffer, { bbox: [-1, -1, 1, 1] });\n' +
      'await ctx.map.addLayer("SCL", bytes.slice().buffer, { bbox: [-1, -1, 1, 1] });\n' +
      // The fixture COG is georeferenced to the Netherlands, so fit it to see it.
      "await ctx.map.fit([4, 51.98, 4.02, 52]);";
    const run = await callTool(page, "run_script", { script });
    expect(run.status).toBe("ok");
    const cogs = run.artifacts?.filter((artifact) => artifact.kind === "cog") ?? [];
    const runId = run.runId ?? "";
    expect(cogs.map((artifact) => artifact.name)).toEqual([
      `scl-${runId.slice(0, 8)}`,
      `scl-${runId.slice(0, 8)}-2`,
    ]);

    const rows = page.locator('[data-testid="layer-item"][data-kind="cog"]');
    await expect(rows).toHaveCount(2);
    const source = Buffer.from(COG_BASE64, "base64");
    // Rows are listed top-first, so the bottom row is the layer the script added
    // first: read them bottom-first and the exports stay in the order they ran.
    for (const [index, cog] of cogs.entries()) {
      const row = rows.nth(cogs.length - 1 - index);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        row.getByTestId("download-cog").click(),
      ]);
      expect(download.suggestedFilename()).toBe(`${cog.name}.tif`);
      expect((await downloadBytes(download)).equals(source)).toBe(true);
    }

    const exported = await railExportLines(page);
    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatch(new RegExp(`^exported scl-${runId.slice(0, 8)}\\.tif, \\d`));
    expect(exported[1]).toMatch(new RegExp(`^exported scl-${runId.slice(0, 8)}-2\\.tif, \\d`));
    // The fixture is an f32 COG. deck.gl used to log "Inferring render pipeline
    // for non-unsigned integers" and draw nothing for it; that error is no
    // longer whitelisted (retro finding #1) — the layer has to paint, which
    // fails until fix/cog-browser-rendering lands. Two same-name layers are
    // stacked, so hide both rows for the basemap-only reference.
    expect(errors).toEqual([]);
    await assertLayerPaints(page, await projectBbox(page, [4, 51.98, 4.02, 52]), async () => {
      for (let index = 0; index < 2; index++) {
        await rows.nth(index).getByTestId("toggle-layer").click();
      }
    });
  });

  test("Scenes exports the pinned ItemCollection, and a layer exports its Item", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const errors = collectErrors(page);
    await openPage(page);

    const scenesButton = page.getByTestId("download-scenes");
    await expect(scenesButton).toBeDisabled();
    await expect(page.locator("#scenes-download-why")).toContainText("No scenes to export");
    expect(await railExportLines(page)).toHaveLength(0);

    const script = [
      "const scenes = await ctx.stac.search({",
      "  bbox: [11.2, 46.5, 11.25, 46.52],",
      '  datetime: "2024-06-01/2024-08-31",',
      "  limit: 3,",
      '  query: { "eo:cloud_cover": { lt: 40 } },',
      "});",
      "const scene = scenes.items[0];",
      'if (!scene) throw new Error("no Sentinel-2 scene covers this box");',
      'ctx.log.info("provenance:" + JSON.stringify(scene));',
      'await ctx.map.addLayer("NDVI provenance", ' +
        "{ values: new Float64Array([0, 0.25, 0.5, 0.75]), width: 2, height: 2 }, " +
        '{ bbox: [-1, -1, 1, 1], palette: "gray", item: scene });',
    ].join("\n");
    const run = await callTool(page, "run_script", { script });
    expect(run.status, run.error).toBe("ok");
    const runId = run.runId ?? "";

    const row = page.getByTestId("layer-item").first();
    await expect(row).toBeVisible();
    await expect(scenesButton).toBeEnabled();

    const rail = (await page.getByTestId("console").locator("pre").textContent()) ?? "";
    const provenanceLine = rail.split("\n").find((line) => line.includes("provenance:"));
    expect(provenanceLine).toBeDefined();
    const provenance = JSON.parse(
      provenanceLine?.slice((provenanceLine.indexOf("provenance:") ?? 0) + "provenance:".length) ??
        "",
    ) as Record<string, unknown>;

    const [scenesDownload] = await Promise.all([
      page.waitForEvent("download"),
      scenesButton.click(),
    ]);
    expect(scenesDownload.suggestedFilename()).toBe(`scenes-${runId.slice(0, 8)}.json`);
    const collectionText = (await downloadBytes(scenesDownload)).toString("utf8");
    expect(collectionText).toContain('\n  "type": "FeatureCollection"');
    const collection = JSON.parse(collectionText) as {
      type: string;
      items: Record<string, unknown>[];
      matched: number;
      next?: string;
    };
    expect(collection.type).toBe("FeatureCollection");
    expect(collection.items).toHaveLength(await page.getByTestId("stac-result").count());
    expect(collection.matched).toBeGreaterThanOrEqual(collection.items.length);
    expect(collection.items[0]).toEqual(provenance);
    const assets = collection.items[0]?.assets as Record<string, { href: string }> | undefined;
    expect(assets?.red?.href).toBeTruthy();

    const [itemDownload] = await Promise.all([
      page.waitForEvent("download"),
      row.getByTestId("download-stac-item").click(),
    ]);
    const itemName = `ndvi-provenance-${runId.slice(0, 8)}`;
    expect(itemDownload.suggestedFilename()).toBe(`${itemName}.json`);
    const savedItem = JSON.parse((await downloadBytes(itemDownload)).toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(savedItem).toEqual(provenance);

    const exported = await railExportLines(page);
    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatch(new RegExp(`^exported scenes-${runId.slice(0, 8)}\\.json, \\d`));
    expect(exported[1]).toMatch(new RegExp(`^exported ${itemName}\\.json, \\d`));
    expect(errors).toEqual([]);
  });

  test("removing a layer revokes its URL and drops its artifacts", async ({ page }) => {
    test.setTimeout(180_000);
    const errors = collectErrors(page);
    await page.addInitScript(`
      (() => {
        const create = URL.createObjectURL.bind(URL);
        const revoke = URL.revokeObjectURL.bind(URL);
        globalThis.__createdUrls = [];
        globalThis.__revokedUrls = [];
        URL.createObjectURL = (blob) => {
          const url = create(blob);
          globalThis.__createdUrls.push({ url, type: blob.type, size: blob.size });
          return url;
        };
        URL.revokeObjectURL = (url) => {
          globalThis.__revokedUrls.push(url);
          revoke(url);
        };
      })();
    `);
    await openPage(page);

    const run = await callTool(page, "run_script", { script: PNG_SCRIPT });
    expect(run.status).toBe("ok");
    const png = run.artifacts?.find((artifact) => artifact.kind === "png");
    const name = png?.name ?? "";
    const row = page.getByTestId("layer-item").first();
    await expect(row).toBeVisible();

    const created = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            __createdUrls: BrowserUrl[];
          }
        ).__createdUrls,
    );
    const layerUrls = created.filter((url) => url.type === "image/png");
    expect(layerUrls).toHaveLength(1);

    await row.getByTestId("remove-layer").click();
    await expect(row).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          (url) =>
            (
              globalThis as unknown as {
                __revokedUrls: string[];
              }
            ).__revokedUrls.includes(url),
          layerUrls[0]?.url ?? "",
        ),
      )
      .toBe(true);

    const gone = await callTool(page, "get_artifact", { runId: run.runId, name });
    expect(gone.error).toContain(`no artifact named "${name}"`);
    expect(await railExportLines(page)).toHaveLength(0);
    expect(errors).toEqual([]);
  });
});
