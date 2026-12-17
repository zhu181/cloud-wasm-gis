import { expect, test, type Page } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";

/**
 * The agent surface (docs/design/ai-integration.md §7, ADR-0017): the page
 * registers three WebMCP tools, and a tool call is a Run — same worker, same ctx,
 * same layer registry as the Run button.
 *
 * Driven through `document.modelContext` exactly as an agent would, not through
 * any UI the page offers (there is none: the design excludes an agent chat).
 * Real network, so the budgets match tests/star-chain.spec.ts.
 */

interface ToolContext {
  getTools(): Promise<{ name: string }[]>;
  executeTool(tool: unknown, input?: Record<string, unknown>): Promise<string>;
}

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
  text?: string;
  layerIds?: string[];
  runId?: string;
  artifacts?: ArtifactDescriptor[];
  name?: string;
  mime?: string;
  bytes?: number;
  base64?: string;
};

async function toolNames(page: Page) {
  return page.evaluate(async () => {
    const context = (globalThis as unknown as { document?: { modelContext?: ToolContext } })
      .document?.modelContext;
    if (context === undefined) return null;
    return (await context.getTools()).map((tool) => tool.name);
  });
}

async function callTool(page: Page, name: string, input: Record<string, unknown>) {
  return page.evaluate(
    async ({ name, input }) => {
      const context = (globalThis as unknown as { document?: { modelContext?: ToolContext } })
        .document?.modelContext;
      if (context === undefined) throw new Error("no document.modelContext");
      const tool = (await context.getTools()).find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      const raw = await context.executeTool(tool, input);
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    },
    { name, input },
  ) as Promise<ToolResult>;
}

// A small Alpine window, fixed rather than drawn: an agent has no map to drag.
// `box`, not `AOI` — runScript prepends `const AOI = …` to every script.
const SCRIPT = `
const box = [11.2, 46.5, 11.25, 46.52];
const scenes = await ctx.stac.search({
  bbox: box,
  datetime: "2024-06-01/2024-08-31",
  limit: 3,
  query: { "eo:cloud_cover": { lt: 40 } },
});
const scene = scenes.items[0];
if (!scene) throw new Error("no Sentinel-2 scene covers this box");
const size = 128;
const red = await ctx.raster.window(scene, { asset: "red", bbox: box, size });
const nir = await ctx.raster.window(scene, { asset: "nir", bbox: box, size });
const ndvi = new Float64Array(red.values.length);
for (let i = 0; i < ndvi.length; i++) {
  const r = red.values[i];
  const n = nir.values[i];
  ndvi[i] = Number.isNaN(r) || Number.isNaN(n) || n + r === 0 ? Number.NaN : (n - r) / (n + r);
}
await ctx.map.addLayer("NDVI", { values: ndvi, width: red.width, height: red.height }, { bbox: red.bbox, palette: "ndvi" });
return scene;
`;

test.describe("agent tools", () => {
  test("registers exactly the three tools", async ({ page }) => {
    // The 30 s default is shared with page.goto, the registration poll, and the
    // tool call; a saturated 18-worker run can spend it before the call. The
    // poll keeps its own 30 s bound, so a real registration failure still fails
    // as a poll assertion.
    test.setTimeout(120_000);
    const consoleErrors = collectErrors(page);
    // No backend in tests (ADR-0011): a stub beats a tracked public/config.json.
    await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
    await page.goto("/");

    // Registration is an effect after mount, and a cold dev server may still do
    // one dependency-optimisation reload under us — retry through both.
    await expect
      .poll(
        async () => {
          try {
            return (await toolNames(page))?.sort() ?? null;
          } catch {
            return null;
          }
        },
        { timeout: 30_000 },
      )
      .toEqual(["get_artifact", "get_ctx_api", "run_script"]);

    const api = await callTool(page, "get_ctx_api", { section: "stac" });
    expect(api.text).toContain("ctx.stac");
    expect(api.text).not.toContain("ctx.openeo");

    expect(consoleErrors).toEqual([]);
  });

  test("a broken script is an error result, not a rejected call", async ({ page }) => {
    // Same budget as the registration test above: under load, page.goto can use
    // most of the default 30 s before the script-error call runs.
    test.setTimeout(120_000);
    const consoleErrors = collectErrors(page);
    // No backend in tests (ADR-0011): a stub beats a tracked public/config.json.
    await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
    await page.goto("/");
    await expect
      .poll(
        async () => {
          try {
            return (await toolNames(page))?.length ?? 0;
          } catch {
            return 0;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(3);

    const result = await callTool(page, "run_script", { script: 'throw new Error("boom")' });
    expect(result.status).toBe("error");
    expect(result.error).toContain("boom");

    // A tool result the agent can read is not a console error for the page.
    expect(consoleErrors).toEqual([]);
  });

  test("a run_script call drives the star chain, and a second call is refused", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const consoleErrors = collectErrors(page);
    // No backend in tests (ADR-0011): a stub beats a tracked public/config.json.
    await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
    await page.goto("/");
    await expect
      .poll(
        async () => {
          try {
            return (await toolNames(page))?.length ?? 0;
          } catch {
            return 0;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(3);

    // Start the agent's Run and do not wait for it: the refusal has to happen
    // while it is genuinely in flight, which the network guarantees.
    await page.evaluate((script) => {
      const context = (globalThis as unknown as { document?: { modelContext?: ToolContext } })
        .document?.modelContext;
      if (context === undefined) throw new Error("no document.modelContext");
      void (async () => {
        const tool = (await context.getTools()).find(
          (candidate) => candidate.name === "run_script",
        );
        if (tool !== undefined) await context.executeTool(tool, { script });
      })();
    }, SCRIPT);

    await expect(page.getByTestId("run-button")).toBeDisabled({ timeout: 30_000 });

    const refused = await callTool(page, "run_script", { script: "return 1" });
    expect(refused.status).toBe("error");
    expect(refused.error).toContain("already in progress");

    // The layer the script added is in the main-thread registry, like any Run's.
    await expect(page.getByTestId("layer-item").first()).toBeVisible({ timeout: 240_000 });
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    // The rail's opening line names the tool that started this Run, so an agent
    // run is distinguishable from one a human started in the same console.
    await expect(page.getByTestId("console")).toContainText("run started by run_script (agent)", {
      timeout: 240_000,
    });
    expect(consoleErrors).toEqual([]);
  });

  test("a layer is a descriptor, and get_artifact returns its bytes", async ({ page }) => {
    test.setTimeout(120_000);
    const consoleErrors = collectErrors(page);
    await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
    await page.goto("/");
    await expect
      .poll(
        async () => {
          try {
            return (await toolNames(page))?.length ?? 0;
          } catch {
            return 0;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(3);

    const run = await callTool(page, "run_script", {
      script:
        'await ctx.map.addLayer("NDVI", { values: new Float64Array([0, 1, 0, 1]), width: 2, height: 2 }, ' +
        '{ bbox: [-1, -1, 1, 1], palette: "gray" });',
    });
    expect(run.status).toBe("ok");
    const png = run.artifacts?.find((artifact) => artifact.kind === "png");
    expect(png).toBeDefined();
    expect(png?.mime).toBe("image/png");
    expect(png?.bytes).toBeGreaterThan(0);

    const fetched = await callTool(page, "get_artifact", {
      runId: run.runId,
      name: png?.name,
    });
    expect(fetched.name).toBe(png?.name);
    expect(fetched.mime).toBe("image/png");
    expect(fetched.bytes).toBe(png?.bytes);
    expect(fetched.base64?.slice(0, 8)).toBe("iVBORw0K");
    expect(Buffer.from(fetched.base64 ?? "", "base64").byteLength).toBe(png?.bytes);

    expect(consoleErrors).toEqual([]);
  });

  test("a lowered get_artifact cap refuses over-cap bytes and names the page download", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const consoleErrors = collectErrors(page);
    await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
    // The test-only seam (ADR-0019 §5): the real page reads the cap from the URL.
    await page.goto("/?maxArtifactBytes=1");
    await expect
      .poll(
        async () => {
          try {
            return (await toolNames(page))?.length ?? 0;
          } catch {
            return 0;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(3);

    const run = await callTool(page, "run_script", {
      script:
        'await ctx.map.addLayer("NDVI", { values: new Float64Array([0, 1, 0, 1]), width: 2, height: 2 }, ' +
        '{ bbox: [-1, -1, 1, 1], palette: "gray" });',
    });
    expect(run.status).toBe("ok");
    const png = run.artifacts?.find((artifact) => artifact.kind === "png");
    expect(png?.bytes).toBeGreaterThan(1);

    const refused = await callTool(page, "get_artifact", {
      runId: run.runId,
      name: png?.name,
    });
    expect(refused.status).toBe("error");
    expect(refused.error).toContain(`${png?.bytes} bytes`);
    expect(refused.error).toContain("page download");

    expect(consoleErrors).toEqual([]);
  });
});
