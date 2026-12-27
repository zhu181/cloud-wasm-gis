// The generated catalogue and the adapter's contract (#76, #77).
//
// The catalogue is a build artifact (scripts/generate-tool-catalogue.mjs), so
// these tests are also its drift guard: they fail if the generator stops
// producing something the three consumers rely on.

import { describe, expect, it } from "vite-plus/test";
import {
  MAX_ARTIFACTS_PER_RUN,
  MAX_OUTPUT_BYTES_PER_RUN,
  MAX_STDOUT_BYTES,
  MANIFEST_VERSION,
  capStdout,
  catalogueEntry,
  enforceCaps,
  isFileProducing,
  outputParam,
  scriptHash,
  translateParams,
} from "../src/worker/runner/tool-adapter.ts";
import {
  TOOL_CATALOGUE,
  TOOL_CATALOGUE_VERSION,
  type CatalogueEntry,
} from "../src/generated/tool-catalogue.ts";
import { catalogueSection, formatEntry, searchCatalogue } from "../src/agent/catalogue.ts";
import { callSkeleton, toolLiteralPrefix } from "../src/editor/catalogue-ui.ts";

describe("the generated catalogue", () => {
  it("covers the whole shipped kernel", () => {
    expect(TOOL_CATALOGUE.length).toBe(1066);
    expect(TOOL_CATALOGUE_VERSION).toBe("1.9.0");
    expect(MANIFEST_VERSION).toBe(TOOL_CATALOGUE_VERSION);
  });

  it("is unique and every entry has a category and summary", () => {
    // Manifest order, not id order: the kernel lists them by category.
    const ids = TOOL_CATALOGUE.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of TOOL_CATALOGUE) {
      expect(entry.category, entry.id).not.toBe("");
      expect(entry.summary, entry.id).not.toBe("");
    }
  });

  it("marks placeholder-default manifests as unvalidated and leaves the rest alone", () => {
    const unvalidated = TOOL_CATALOGUE.filter((entry) => entry.unvalidated);
    expect(unvalidated.length).toBeGreaterThan(0);
    expect(unvalidated.length).toBeLessThan(TOOL_CATALOGUE.length);
    // A tool whose manifest names a real default file is not placeholder-flagged…
    expect(catalogueEntry("reproject_raster")!.unvalidated).toBe(false);
    // …and one whose input default is `dem.tif` is, badge and all.
    expect(catalogueEntry("slope")!.unvalidated).toBe(true);
  });
});

describe("translateParams", () => {
  const bytes = () => new ArrayBuffer(4);

  it("maps required inputs, enums and scalars to argv", () => {
    const { args, input } = translateParams("slope", {
      input: bytes(),
      units: "degrees",
      z_factor: 2,
    });
    expect(args).toEqual(["--input=/work/input.tif", "--units=degrees", "--z_factor=2"]);
    expect(Object.keys(input)).toEqual(["input.tif"]);
  });

  it("rejects an unknown param and names the ones that exist", () => {
    const error = (() => {
      try {
        translateParams("slope", { input: bytes(), bogus: 1 });
      } catch (e) {
        return e as { hint?: string };
      }
      return null;
    })();
    expect(error?.hint).toMatch(/its params are: input, units, z_factor, output/);
  });

  it("rejects a missing required param", () => {
    expect(() => translateParams("slope", { units: "degrees" })).toThrow(/needs "input"/);
  });

  it("rejects an enum value outside the manifest options", () => {
    // The manifest's own order is the hint's order.
    expect(() => translateParams("slope", { input: bytes(), units: "gradians" })).toThrow(
      /degrees, radians, percent/,
    );
  });

  it("rejects a string where the manifest says number — no coercion", () => {
    expect(() => translateParams("slope", { input: bytes(), z_factor: "2" })).toThrow(
      /is a number/,
    );
  });

  it("rejects a non-boolean for a bool param", () => {
    const boolTool = TOOL_CATALOGUE.find((entry) =>
      entry.params.some((param) => param.kind === "bool" && param.name !== "output"),
    )!;
    const param = boolTool.params.find((p) => p.kind === "bool")!;
    expect(() => translateParams(boolTool.id, { [param.name]: "yes" })).toThrow(/bool/);
  });

  it("rejects a path outside /work and one that climbs out of it", () => {
    expect(() => translateParams("slope", { input: "/etc/passwd" })).toThrow(/outside \/work/);
    expect(() => translateParams("slope", { input: "/work/../etc/passwd" })).toThrow(/climbs out/);
  });

  it("accepts a /work path and an https URL for an input", () => {
    const local = translateParams("slope", { input: "/work/dem.tif" });
    expect(local.args[0]).toBe("--input=/work/dem.tif");
    expect(Object.keys(local.input)).toEqual([]);

    const remote = translateParams("slope", { input: "https://example.org/dem.tif" });
    expect(remote.args[0]).toBe("--input=https://example.org/dem.tif");
  });

  it("copies typed arrays into /work like ArrayBuffers", () => {
    const { input } = translateParams("slope", { input: new Uint8Array([1, 2, 3]) });
    expect([...input["input.tif"]!]).toEqual([1, 2, 3]);
  });
});

describe("file-producing tools and caps", () => {
  it("recognises the file-producing shapes the catalogue actually has", () => {
    expect(isFileProducing(catalogueEntry("slope")!)).toBe(true);
    expect(outputParam(catalogueEntry("slope")!)).toBe("output");
    // An input-only tool produces nothing, so an empty harvest is not a lie.
    const reader = TOOL_CATALOGUE.find((entry) => entry.params.every((p) => p.kind !== "output"))!;
    expect(isFileProducing(reader)).toBe(false);
  });

  it("caps artifacts and total bytes per run", () => {
    const caps = { artifacts: 0, bytes: 0 };
    expect(() =>
      enforceCaps(caps, { "a.tif": new ArrayBuffer(8), "b.tif": new ArrayBuffer(8) }),
    ).not.toThrow();
    expect(caps).toEqual({ artifacts: 2, bytes: 16 });

    const full = { artifacts: MAX_ARTIFACTS_PER_RUN, bytes: 0 };
    expect(() => enforceCaps(full, { "late.tif": new ArrayBuffer(1) })).toThrow(/50/);

    const heavy = { artifacts: 0, bytes: MAX_OUTPUT_BYTES_PER_RUN - 1 };
    expect(() => enforceCaps(heavy, { "big.tif": new ArrayBuffer(2) })).toThrow(/256 MiB/);
  });

  it("caps stdout and says so", () => {
    const lines = new Array<string>(1000).fill("y".repeat(200));
    const capped = capStdout(lines);
    expect(capped.join("\n").length).toBeLessThan(MAX_STDOUT_BYTES + 200);
    expect(capped.at(-1)).toMatch(/truncated at 64 KiB \(1000 lines total\)/);
    // Under the cap, nothing is touched.
    expect(capStdout(["one", "two"])).toEqual(["one", "two"]);
  });

  it("hashes a script deterministically and differently for different text", () => {
    expect(scriptHash("ctx.map.addLayer()")).toBe(scriptHash("ctx.map.addLayer()"));
    expect(scriptHash("a")).not.toBe(scriptHash("b"));
    expect(scriptHash("")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("the catalogue's consumers", () => {
  it("searches by id, summary and category, and caps the page", () => {
    const byId = searchCatalogue("slope");
    expect(byId.entries[0]!.id).toBe("slope");
    expect(byId.total).toBeGreaterThanOrEqual(1);

    const page = searchCatalogue("", "Raster", 10);
    expect(page.entries).toHaveLength(10);
    expect(page.total).toBeGreaterThan(10);
    expect(page.entries.every((entry) => entry.category === "Raster")).toBe(true);

    expect(searchCatalogue("zzz-nothing-matches").total).toBe(0);
  });

  it("formats a hit with its params and unvalidated badge", () => {
    const text = formatEntry(catalogueEntry("slope")!);
    expect(text).toContain("slope —");
    expect(text).toContain("units");
    expect(text).toContain("unvalidated");
    expect(formatEntry(catalogueEntry("reproject_raster")!)).not.toContain("unvalidated");
  });

  it("answers get_ctx_api's tools section three ways", () => {
    const listing = catalogueSection();
    expect(listing).toContain("1066 tools");
    expect(listing).toContain("## Raster");
    expect(listing).toContain("no security sandbox");

    const hit = catalogueSection("slope");
    expect(hit).toContain("slope —");
    expect(hit).toContain("input* (input("); // required params carry a *

    expect(catalogueSection("zzz-nothing-matches")).toContain("no tool matches");
  });

  it("suggests closest candidates when a tool query matches nothing", () => {
    const out = catalogueSection("slpo");
    expect(out).toContain("no tool matches \"slpo\"");
    expect(out).toContain("Closest matches:");
    expect(out).toContain("slope");
  });

  it("inserts a skeleton whose required params the adapter accepts", () => {
    const entry: CatalogueEntry = catalogueEntry("reproject_raster")!;
    const skeleton = callSkeleton(entry);
    expect(skeleton).toContain('ctx.tool("reproject_raster"');
    expect(skeleton).toContain("epsg:");
    expect(skeleton).not.toContain("output:"); // the adapter injects it
  });

  it("finds the ctx.tool( literal under the cursor in Monaco", () => {
    const line = 'const x = await ctx.tool("slo';
    expect(toolLiteralPrefix(line, line.length + 1)).toBe("slo");
    expect(toolLiteralPrefix("ctx.tool(", 10)).toBe("");
    expect(toolLiteralPrefix("ctx.tool(id, {}", 16)).toBeNull();
    expect(toolLiteralPrefix('await ctx.map.addLayer("x', 23)).toBeNull();
  });
});
