import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_SEARCH, SEARCH_SCRIPT, searchScript } from "../src/editor/sample.ts";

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
