// Standard MCP, end to end: an MCP client (stdio JSON-RPC, exactly what Claude
// Code / Cursor / Windsurf speak) → @mcp-b/webmcp-local-relay on loopback →
// the page's WebMCP tools → the worker → a Run.
//
// This is the third acceptance row of issue #22 that no in-page test can prove:
// the tools are not only reachable through `document.modelContext`, they are
// reachable the way a real client reaches them. The relay and its browser embed
// come from the same installed package, so the two sides share a major version.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { collectErrors } from "./helpers/console.ts";

const RELAY = fileURLToPath(
  new URL("../node_modules/@mcp-b/webmcp-local-relay/dist/cli.mjs", import.meta.url),
);
const EMBED = fileURLToPath(
  new URL("../node_modules/@mcp-b/webmcp-local-relay/dist/browser/embed.js", import.meta.url),
);
// The embed reads `document.currentScript.src` to build the blob iframe that
// speaks to the relay, so it must be loaded from a URL — `addScriptTag({ path })`
// fails with "The relay embed script must be loaded from a URL". Serving the same
// bytes from the page's own origin keeps that URL real without copying the file
// into the build.
const EMBED_SOURCE = readFileSync(EMBED, "utf8");
// The embed fetches its widget relative to its own URL; serve that too.
const WIDGET_SOURCE = readFileSync(
  fileURLToPath(
    new URL("../node_modules/@mcp-b/webmcp-local-relay/dist/browser/widget.html", import.meta.url),
  ),
  "utf8",
);
// Not the relay's default 9333: Windows lets a second process bind the same
// port, so a stray relay from an earlier run would silently answer the page
// while the client talked to a different child. A port nothing else uses keeps
// the two ends of this test unambiguous.
const PORT = 19433;
// Mirrors playwright.config.ts: preview (4173) is the default, PLAYWRIGHT_DEV=1
// runs against the dev server (5173).
const ORIGIN =
  process.env.PLAYWRIGHT_DEV === "1" ? "http://localhost:5173" : "http://localhost:4173";

// One relay, one port: serial, and only one test in the file.
test.describe.configure({ mode: "serial" });

async function pageToolNames(page: Page) {
  return page.evaluate(async () => {
    const context = (
      globalThis as unknown as {
        document?: { modelContext?: { getTools?: () => Promise<{ name: string }[]> } };
      }
    ).document?.modelContext;
    return context?.getTools === undefined
      ? []
      : (await context.getTools()).map((tool) => tool.name);
  });
}

function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  const text = content?.find((part) => part.type === "text")?.text ?? "";
  // The relay forwards the tool's return value JSON-stringified.
  return JSON.parse(text) as Record<string, unknown>;
}

test("an MCP client calls all three tools through the relay", async ({ page }) => {
  test.setTimeout(180_000);
  const consoleErrors = collectErrors(page);
  await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [RELAY, "--port", String(PORT), "--widget-origin", ORIGIN],
    stderr: "pipe",
  });
  const client = new Client({ name: "cloud-wasm-gis-ci", version: "0.0.0" });

  try {
    await client.connect(transport);

    await page.route("**/relay-embed.js", (route) =>
      route.fulfill({ contentType: "text/javascript", body: EMBED_SOURCE }),
    );
    await page.route("**/widget.html", (route) =>
      route.fulfill({ contentType: "text/html", body: WIDGET_SOURCE }),
    );
    await page.goto("/");
    await expect
      .poll(() => pageToolNames(page), { timeout: 30_000 })
      .toEqual(["get_artifact", "get_ctx_api", "run_script"]);

    // The page answers the relay only once the embed is in it. The script tag is
    // built by hand because `addScriptTag` takes no attributes, and the relay port
    // is a `data-relay-port` attribute on the embed itself.
    await page.evaluate((port) => {
      // Typed structurally: this file compiles under the node tsconfig, which has no DOM lib.
      const { document: doc } = globalThis as unknown as {
        document: {
          createElement(tag: string): {
            src: string;
            setAttribute(name: string, value: string): void;
          };
          body: { append(node: unknown): void };
        };
      };
      const script = doc.createElement("script");
      script.src = "/relay-embed.js";
      script.setAttribute("data-relay-port", String(port));
      doc.body.append(script);
    }, PORT);

    // 1. The relay publishes the page's tools to the MCP client, alongside its
    //    own four management tools.
    await expect
      .poll(async () => (await client.listTools()).tools.map((tool) => tool.name), {
        timeout: 60_000,
      })
      .toEqual(expect.arrayContaining(["run_script", "get_ctx_api", "get_artifact"]));

    // 2. get_ctx_api round-trips the checked-in reference.
    const api = payload(
      await client.callTool({ name: "get_ctx_api", arguments: { section: "stac" } }),
    );
    expect(String(api.text)).toContain("interface StacApi");

    // 3. run_script is a Run: a script that throws comes back as a value.
    const broken = payload(
      await client.callTool({
        name: "run_script",
        arguments: { script: 'throw new Error("mcp-boom")' },
      }),
    );
    expect(broken.status).toBe("error");
    expect(String(broken.error)).toContain("mcp-boom");

    // 4. And a real Run: bbox → STAC → windowed COG reads → NDVI → layer,
    //    driven entirely by an MCP tool call. The same chain `tests/agent.spec.ts`
    //    proves in-page, now over the wire a Claude Code / Cursor session uses.
    const chain = payload(
      await client.callTool({
        name: "run_script",
        arguments: {
          script: [
            "const box = [11.2, 46.5, 11.25, 46.52];",
            "const scenes = await ctx.stac.search({",
            "  bbox: box,",
            '  datetime: "2024-06-01/2024-08-31",',
            "  limit: 3,",
            '  query: { "eo:cloud_cover": { lt: 40 } },',
            "});",
            "const scene = scenes.items[0];",
            'if (!scene) throw new Error("no Sentinel-2 scene covers this box");',
            "const size = 128;",
            'const red = await ctx.raster.window(scene, { asset: "red", bbox: box, size });',
            'const nir = await ctx.raster.window(scene, { asset: "nir", bbox: box, size });',
            "const ndvi = new Float64Array(red.values.length);",
            "for (let i = 0; i < ndvi.length; i++) {",
            "  const r = red.values[i];",
            "  const n = nir.values[i];",
            "  ndvi[i] = Number.isNaN(r) || Number.isNaN(n) || n + r === 0 ? Number.NaN : (n - r) / (n + r);",
            "}",
            'await ctx.map.addLayer("MCP NDVI", { values: ndvi, width: red.width, height: red.height }, { bbox: red.bbox, palette: "ndvi" });',
            "return scene;",
          ].join("\n"),
        },
      }),
    );
    expect(chain.status, `run_script: ${JSON.stringify(chain.logs)}`).toBe("ok");
    expect(chain.layerIds).toHaveLength(1);

    // 5. The layer is an artifact an MCP client can read back, bytes and all.
    const artifacts = chain.artifacts as
      | { name: string; kind: string; mime: string; bytes: number }[]
      | undefined;
    const png = artifacts?.find((artifact) => artifact.kind === "png");
    expect(png, `artifacts: ${JSON.stringify(artifacts)}`).toBeDefined();
    const fetched = payload(
      await client.callTool({
        name: "get_artifact",
        arguments: { runId: chain.runId, name: png?.name },
      }),
    );
    expect(fetched.mime).toBe("image/png");
    expect(fetched.bytes).toBe(png?.bytes);
    expect(String(fetched.base64)).toMatch(/^iVBORw0KGgo/);

    expect(consoleErrors).toEqual([]);
  } finally {
    await transport.close().catch(() => {});
  }
});
