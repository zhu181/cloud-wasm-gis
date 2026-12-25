// The Explorer's form rules, extracted so they can be proven without a browser:
// which fields are wrong, what the user is shown after clamping, and — the part
// that matters — that the search which runs is the value they can now see
// (docs/design/run-rail.md §2.5).

import { describe, expect, it } from "vite-plus/test";
import {
  checkExplorer,
  clearFieldErrors,
  DATE_PRESETS,
  presetRange,
} from "../src/shell/explorer-form.ts";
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

describe("sort reaches the search (#74)", () => {
  it("an undefined sort is omitted, so the script asks for no ordering", () => {
    expect(form().search).not.toHaveProperty("sort");
  });

  it("a chosen sort is carried into the search unchanged", () => {
    expect(form({ sort: "date-desc" }).search?.sort).toBe("date-desc");
    expect(form({ sort: "cloud" }).search?.sort).toBe("cloud");
  });

  it("sort does not affect validity: a bad date still blocks the search", () => {
    expect(form({ start: "2025-01-01", sort: "cloud" }).search).toBeNull();
  });
});

describe("date presets (#74)", () => {
  it("offers 30 days, 90 days and a year", () => {
    expect(DATE_PRESETS.map((preset) => preset.id)).toEqual(["30d", "90d", "1y"]);
  });

  it("ends today and starts the requested number of days back", () => {
    const today = new Date("2026-03-15T12:00:00Z");
    expect(presetRange("30d", today)).toEqual({ start: "2026-02-13", end: "2026-03-15" });
    expect(presetRange("90d", today)).toEqual({ start: "2025-12-15", end: "2026-03-15" });
    expect(presetRange("1y", today)).toEqual({ start: "2025-03-15", end: "2026-03-15" });
  });

  it("a preset range is a valid, in-order form value", () => {
    const range = presetRange("30d", new Date("2026-03-15T00:00:00Z"));
    expect(form({ start: range.start, end: range.end }).invalid).toEqual([]);
  });
});
