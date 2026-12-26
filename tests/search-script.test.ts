import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_SEARCH, SEARCH_SCRIPT, resumeScript, searchScript } from "../src/editor/sample.ts";

// The Explorer's whole claim is that the form edits the script visibly and
// nothing else — so the generated code is the thing worth testing.
describe("the generated search script", () => {
  it("splices the form values in as literals", () => {
    const code = searchScript({ datetime: "2020-01-01/2020-02-01", maxCloud: 12, limit: 3 });
    expect(code).toContain('datetime: "2020-01-01/2020-02-01"');
    expect(code).toContain('"eo:cloud_cover": { lt: 12 }');
    expect(code).toContain("limit: 3");
    expect(code).toContain("bbox: AOI");
  });

  it("keeps bbox and the log line so a drawn AOI and its item count still work", () => {
    const code = searchScript(DEFAULT_SEARCH);
    expect(code).toContain("bbox: AOI");
    expect(code).toContain("scenes.items.length");
    expect(code).toContain("scene(s)");
  });

  it("is the same script the app runs on draw, with the defaults", () => {
    expect(SEARCH_SCRIPT).toBe(searchScript(DEFAULT_SEARCH));
    expect(DEFAULT_SEARCH).toEqual({
      datetime: "2024-01-01/2024-12-31",
      maxCloud: 60,
      limit: 8,
      // #74: the clearest scene first, so "add as layer" opens the obvious one.
      sort: "cloud",
    });
  });

  it("omits collections unless one was picked, and splices it when it was", () => {
    expect(searchScript(DEFAULT_SEARCH)).not.toContain("collections:");
    const code = searchScript({
      collection: "sentinel-2-l2a",
      datetime: "2024-01-01/2024-12-31",
      maxCloud: 60,
      limit: 8,
    });
    expect(code).toContain('collections: ["sentinel-2-l2a"]');
  });

  it("cannot be broken by a quote in a value", () => {
    const code = searchScript({ datetime: 'x"/**/', maxCloud: 0, limit: 1 });
    expect(code).toContain('datetime: "x\\"/**/"');
  });
});

describe("the openEO script", () => {
  it("loads the collection it was given", async () => {
    const { openEOScript } = await import("../src/editor/sample.ts");
    expect(openEOScript("SENTINEL_2_L2A")).toContain('id: "SENTINEL_2_L2A"');
    expect(openEOScript("X")).toContain("load_collection");
  });
});

// ADR-0015's other half: resuming must never mint a second job, and the
// stored title is user data — it cannot break the code it is written into.
describe("the resume script", () => {
  const script = resumeScript({
    id: "j-9f31",
    title: "NDVI over the drawn AOI",
    submittedAt: "2026-12-10T10:00:00.000Z",
  });

  it("re-attaches by id instead of submitting", () => {
    expect(script).toContain('ctx.openeo.job("j-9f31")');
    expect(script).not.toContain("ctx.openeo.submit");
    expect(script).toContain("await job.status()");
    expect(script).toContain("ctx.raster.load(result");
  });

  it("says which job, so the console is the record", () => {
    expect(script).toContain("Resuming job j-9f31");
    expect(script).toContain("NDVI over the drawn AOI");
  });

  it("strips anything in the title that could break the template", () => {
    const hostile = resumeScript({
      id: "j-1",
      title: 'a `b ${x} "c"',
      submittedAt: "2026-12-10T10:00:00.000Z",
    });
    const layerLine = hostile.split("\n").find((line) => line.startsWith("  `resumed:"));
    // `$` and `"` are dropped by resumeScript's sanitiser, so the emitted
    // literal has exactly the two backticks that make it a literal.
    expect(layerLine).toBe("  `resumed: a b {x} c`,");
  });
});

describe("sort and paging (#74)", () => {
  it("splices a catalogue sortby, and omits it when no sort was chosen", () => {
    const params = {
      datetime: "2024-01-01/2024-12-31",
      maxCloud: 60,
      limit: 8,
    };
    expect(searchScript(params)).not.toContain("sortby:");

    const sorted = searchScript({ ...params, sort: "date-desc" });
    expect(sorted).toContain('sortby: [{"field":"datetime","direction":"desc"}]');

    const byCloud = searchScript({ ...params, sort: "cloud" });
    expect(byCloud).toContain('"field":"properties.eo:cloud_cover"');
    expect(byCloud).toContain('"direction":"asc"');
  });

  it("splices the cursor only when paging, so page one stays unchanged", () => {
    const params = { datetime: "2024-01-01/2024-12-31", maxCloud: 60, limit: 8 };
    expect(searchScript(params)).not.toContain("cursor:");
    expect(searchScript(params, '{"token":"abc"}')).toContain('cursor: "{\\"token\\":\\"abc\\"}"');
  });

  it("a paged script carries every field the first page did", () => {
    const params = {
      datetime: "2024-01-01/2024-12-31",
      maxCloud: 60,
      limit: 8,
      sort: "cloud" as const,
    };
    const first = searchScript(params);
    const paged = searchScript(params, "page-2");
    // Paging adds the cursor and changes nothing else.
    expect(paged.replace(/  cursor: .*\n/, "")).toBe(first);
  });
});
