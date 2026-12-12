// The Explorer's form rules, extracted so they can be proven without a browser:
// which fields are wrong, what the user is shown after clamping, and — the part
// that matters — that the search which runs is the value they can now see
// (docs/design/run-rail.md §2.5).

import { describe, expect, it } from "vite-plus/test";
import { checkExplorer, clearFieldErrors } from "../src/shell/explorer-form.ts";
import { DEFAULT_SEARCH } from "../src/editor/sample.ts";

function form(overrides: Partial<Parameters<typeof checkExplorer>[0]> = {}) {
  return checkExplorer({
    start: "2024-01-01",
    end: "2024-12-31",
    cloud: String(DEFAULT_SEARCH.maxCloud),
    limit: String(DEFAULT_SEARCH.limit),
    ...overrides,
  });
}

describe("checkExplorer", () => {
  it("passes a valid form through unchanged, with no errors", () => {
    const check = form();

    expect(check.errors).toEqual({});
    expect(check.invalid).toEqual([]);
    expect(check.search).toEqual({
      datetime: "2024-01-01/2024-12-31",
      maxCloud: DEFAULT_SEARCH.maxCloud,
      limit: DEFAULT_SEARCH.limit,
    });
  });

  it("accepts an open date range, as the editor's scripts do", () => {
    expect(form({ start: "" }).search?.datetime).toBe("/2024-12-31");
    expect(form({ end: "" }).search?.datetime).toBe("2024-01-01/");
    expect(form({ start: "", end: "" }).search?.datetime).toBe("/");
  });

  it("owns the date-order error on both dates, and searches nothing", () => {
    const check = form({ start: "2024-12-31", end: "2024-01-01" });

    expect(check.errors.from).toBe("The start date is after the end date.");
    expect(check.errors.to).toBe("The start date is after the end date.");
    expect(check.invalid).toEqual(["from", "to"]);
    expect(check.search).toBeNull();
  });

  it("does not call a form invalid when one side of the range is open", () => {
    expect(form({ start: "2024-12-31", end: "" }).invalid).toEqual([]);
    expect(form({ start: "", end: "2024-01-01" }).invalid).toEqual([]);
  });

  it("clamps Cloud ≤ % to 0–100 and writes the clamped value back", () => {
    const high = form({ cloud: "150" });
    expect(high.values.cloud).toBe("100");
    expect(high.search?.maxCloud).toBe(100);

    const low = form({ cloud: "-5" });
    expect(low.values.cloud).toBe("0");
    expect(low.search?.maxCloud).toBe(0);
  });

  it("clamps Scenes to 1–100 and rounds it, as the worker expects an integer", () => {
    const high = form({ limit: "150" });
    expect(high.values.limit).toBe("100");
    expect(high.search?.limit).toBe(100);

    const low = form({ limit: "0" });
    expect(low.values.limit).toBe("1");
    expect(low.search?.limit).toBe(1);

    expect(form({ limit: "2.6" }).values.limit).toBe("3");
  });

  it("shows the default instead of searching a value the user cannot see", () => {
    const cloud = form({ cloud: "abc" });
    expect(cloud.values.cloud).toBe(String(DEFAULT_SEARCH.maxCloud));
    expect(cloud.search?.maxCloud).toBe(DEFAULT_SEARCH.maxCloud);

    const limit = form({ limit: "" });
    expect(limit.values.limit).toBe(String(DEFAULT_SEARCH.limit));
    expect(limit.search?.limit).toBe(DEFAULT_SEARCH.limit);
  });

  it("never reports a clamp as an error — it corrects and says so visibly", () => {
    expect(form({ cloud: "150", limit: "0" }).errors).toEqual({});
    expect(form({ cloud: "150", limit: "0" }).invalid).toEqual([]);
  });

  it("never calls a clamped number invalid: only the dates can be wrong", () => {
    expect(form({ cloud: "abc", limit: "abc" }).invalid).toEqual([]);
    expect(form({ cloud: "150", limit: "0" }).errors).toEqual({});
  });

  it("carries the chosen collection into the search only when one was picked", () => {
    expect(form().search?.collection).toBeUndefined();
    expect(form({ collection: "sentinel-2-l2a" }).search?.collection).toBe("sentinel-2-l2a");
  });

  it("leaves the form values readable even when the search is refused", () => {
    const check = form({ start: "2024-12-31", end: "2024-01-01", cloud: "150" });
    expect(check.values).toEqual({
      start: "2024-12-31",
      end: "2024-01-01",
      cloud: "100",
      limit: String(DEFAULT_SEARCH.limit),
    });
  });
});

describe("clearFieldErrors", () => {
  const backwards = form({ start: "2024-12-31", end: "2024-01-01" }).errors;

  it("clears the shared date message when either date changes", () => {
    // One sentence sits beside both dates, so editing one re-decides the range.
    expect(clearFieldErrors(backwards, "from")).toEqual({});
    expect(clearFieldErrors(backwards, "to")).toEqual({});
  });

  it("keeps an untouched error, and the same object when there is nothing to clear", () => {
    expect(clearFieldErrors({ from: "x" }, "to")).toEqual({ from: "x" });
    const clean = form().errors;
    expect(clearFieldErrors(clean, "from")).toBe(clean);
  });
});
