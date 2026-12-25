// The v1 memory budget counts total retained bytes, not one allocation (#70).
// These are the rules the resolution states: soft at 1 GiB (warn, continue),
// hard at 1.5 GiB (refuse before allocating), and every release counted back.

import { describe, expect, it } from "vite-plus/test";
import {
  createBudgetLedger,
  formatBytes,
  HARD_LIMIT_BYTES,
  SOFT_LIMIT_BYTES,
} from "../src/worker/runner/budget.ts";

const MiB = 1024 * 1024;

describe("thresholds (#70)", () => {
  it("are 1 GiB soft and 1.5 GiB hard", () => {
    expect(SOFT_LIMIT_BYTES).toBe(1024 * MiB);
    expect(HARD_LIMIT_BYTES).toBe(1536 * MiB);
  });

  it("formats MiB below a GiB and GiB above it", () => {
    expect(formatBytes(512 * MiB)).toBe("512 MiB");
    expect(formatBytes(1536 * MiB)).toBe("1.50 GiB");
  });
});

describe("createBudgetLedger", () => {
  it("adds every allocation, not just the largest", () => {
    const ledger = createBudgetLedger();
    ledger.reserve("handle", 600 * MiB);
    ledger.reserve("handle", 500 * MiB);
    ledger.reserve("layer", 400 * MiB);
    // Three allocations each far under the limit; together over the soft line.
    expect(ledger.total).toBe(1500 * MiB);
  });

  it("warns once at the soft line and keeps going", () => {
    const warnings: number[] = [];
    const ledger = createBudgetLedger({ onSoftWarn: (report) => warnings.push(report.total) });
    ledger.reserve("a", 900 * MiB);
    expect(ledger.warned).toBe(false);
    ledger.reserve("b", 200 * MiB); // 1100 MiB — past the soft line
    expect(ledger.warned).toBe(true);
    expect(warnings).toEqual([1100 * MiB]);
    ledger.reserve("c", 100 * MiB); // still running, no second warning
    expect(warnings).toHaveLength(1);
    expect(ledger.total).toBe(1200 * MiB);
  });

  it("refuses past the hard line before allocating anything", () => {
    const ledger = createBudgetLedger();
    ledger.reserve("handle", 1400 * MiB);
    let thrown: unknown;
    try {
      ledger.reserve("layer", 200 * MiB); // would be 1600 MiB > 1536
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "QUOTA" });
    // Refused means not counted: the ledger is exactly as it was.
    expect(ledger.total).toBe(1400 * MiB);
    expect(ledger.report().entries.map((entry) => entry.label)).toEqual(["handle"]);
  });

  it("names the biggest holder in the refusal, so eviction has a target", () => {
    const ledger = createBudgetLedger();
    ledger.reserve("layer S2A_1", 1200 * MiB);
    ledger.reserve("raster handle", 300 * MiB);
    let hint = "";
    try {
      ledger.reserve("another layer", 100 * MiB);
    } catch (error) {
      hint = (error as { hint?: string }).hint ?? "";
    }
    expect(hint).toContain("layer S2A_1 holds 1.17 GiB");
  });

  it("counts a release back, and a double release changes nothing", () => {
    const ledger = createBudgetLedger();
    const release = ledger.reserve("handle", 400 * MiB);
    ledger.reserve("other", 100 * MiB);
    release();
    release();
    expect(ledger.total).toBe(100 * MiB);
  });

  it("reports largest first", () => {
    const ledger = createBudgetLedger();
    ledger.reserve("small", 10 * MiB);
    ledger.reserve("big", 300 * MiB);
    ledger.reserve("middle", 50 * MiB);
    expect(ledger.report().entries.map((entry) => entry.label)).toEqual(["big", "middle", "small"]);
  });

  it("an unmeasurable allocation is INTERNAL, not a silent zero", () => {
    const ledger = createBudgetLedger();
    expect(() => ledger.reserve("weird", Number.NaN)).toThrow(/no size to count/);
  });

  it("remembers the peak, which survives later releases (#70 run-end report)", () => {
    const ledger = createBudgetLedger();
    const a = ledger.reserve("handle", 700 * MiB);
    ledger.reserve("layer", 300 * MiB);
    expect(ledger.peak).toBe(1000 * MiB);
    a();
    expect(ledger.total).toBe(300 * MiB);
    expect(ledger.peak).toBe(1000 * MiB);
    expect(ledger.report().peak).toBe(1000 * MiB);
  });
});
