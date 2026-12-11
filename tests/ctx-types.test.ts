// Drift guard (docs/worker-protocol.md §4): every pinned member this slice
// implements must appear in BOTH docs/ctx-api.md (pinned v1) and
// src/editor/ctx.d.ts — and ctx.d.ts must not declare a type the pinned doc
// never names.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const doc = readFileSync(new URL("../docs/ctx-api.md", import.meta.url), "utf8");
const dts = readFileSync(new URL("../src/editor/ctx.d.ts", import.meta.url), "utf8");

/** Pinned members implemented by this slice (the M1 slice 1 subset). */
const implemented = [
  "search",
  "window",
  "checkCancel",
  "signal",
  "progress",
  "debug",
  "info",
  "warn",
  "error",
  "v",
  "capabilities",
  "BBox",
  "StacItem",
  "ItemCollection",
  "CogBytes",
  "RasterWindow",
  "StacApi",
  "RasterApi",
  "LogApi",
  "Ctx",
  "CtxError",
  "CtxErrorCode",
  // M2 slice 1 — ctx.run (docs/ctx-api.md §5)
  "run",
  "listTools",
  "tool",
  "rasterCalculator",
  "RunApi",
  "ToolResult",
  "V1ToolId",
  // M4 slice 1 — ctx.ai (docs/ctx-api.md §5b)
  "ai",
  "writeTask",
  "AiApi",
  "AiPlan",
  "AiPlanStep",
  "AiResult",
];

const errorCodes = [
  "INVALID_INPUT",
  "NOT_FOUND",
  "NETWORK",
  "RANGE_UNSUPPORTED",
  "DECODE",
  "TOOL_FAILED",
  "PLUGIN_TRAP",
  "OPONEO_AUTH",
  "QUOTA",
  "CANCELED",
  "INTERNAL",
  "UNSUPPORTED",
  "EMPTY_RESULT",
];

describe("ctx.d.ts drift guard", () => {
  it("declares every implemented pinned member, matching the doc", () => {
    for (const name of implemented) {
      expect(dts, `missing in src/editor/ctx.d.ts: ${name}`).toContain(name);
      expect(doc, `missing in docs/ctx-api.md: ${name}`).toContain(name);
    }
  });

  it("keeps the pinned CtxErrorCode union intact", () => {
    for (const code of errorCodes) {
      expect(dts, `missing error code in ctx.d.ts: ${code}`).toContain(code);
      expect(doc, `missing error code in docs/ctx-api.md: ${code}`).toContain(code);
    }
  });

  it("declares nothing outside the pinned doc", () => {
    const declared = [
      ...dts.matchAll(
        /(?:^|\n)(?:export\s+)?(?:declare\s+)?(?:interface|type|class)\s+([A-Za-z]\w*)/g,
      ),
    ].map((m) => m[1]!);
    expect(declared.length).toBeGreaterThan(0);
    for (const name of declared) {
      expect(doc, `ctx.d.ts declares "${name}" which docs/ctx-api.md never names`).toContain(name);
    }
  });
});
