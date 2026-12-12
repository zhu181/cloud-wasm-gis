import { describe, expect, it } from "vite-plus/test";
import { runStatusText, type RunSnapshot } from "../src/shell/run-status.ts";

function snapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    running: false,
    elapsedMs: null,
    last: null,
    sceneCount: 0,
    layerCount: 0,
    ...overrides,
  };
}

describe("runStatusText", () => {
  it("says nothing worth announcing before the first run", () => {
    expect(runStatusText(snapshot())).toBe("Idle — nothing has run yet");
  });

  it("shows a clock while running, and none when the clock has not started", () => {
    expect(runStatusText(snapshot({ running: true }))).toBe("Running…");
    expect(runStatusText(snapshot({ running: true, elapsedMs: 12_340 }))).toBe("Running — 12.3 s");
  });

  it("reports what a finished run cost, and what it left behind", () => {
    expect(
      runStatusText(snapshot({ last: { status: "ok", ms: 8_420 }, sceneCount: 12, layerCount: 1 })),
    ).toBe("Done in 8.4 s — 12 scenes, 1 layer");
  });

  it("counts in the singular when there is one of a thing", () => {
    expect(
      runStatusText(snapshot({ last: { status: "ok", ms: 1_000 }, sceneCount: 1, layerCount: 1 })),
    ).toBe("Done in 1.0 s — 1 scene, 1 layer");
  });

  it("counts zero scenes as scenes, not as nothing", () => {
    expect(runStatusText(snapshot({ last: { status: "ok", ms: 1_000 } }))).toBe(
      "Done in 1.0 s — 0 scenes, 0 layers",
    );
  });

  it("names failure and cancellation, never a bare 'done'", () => {
    expect(runStatusText(snapshot({ last: { status: "error", ms: 2_100 } }))).toBe(
      "Failed after 2.1 s",
    );
    expect(runStatusText(snapshot({ last: { status: "cancelled", ms: 900 } }))).toBe(
      "Cancelled after 0.9 s",
    );
  });

  it("prefers the run in flight over the one that already settled", () => {
    expect(
      runStatusText(
        snapshot({ running: true, elapsedMs: 3_000, last: { status: "ok", ms: 1_000 } }),
      ),
    ).toBe("Running — 3.0 s");
  });
});
