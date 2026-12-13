// The agent tools (docs/design/ai-integration.md §7): names, schemas,
// annotations, output caps, and the rule that a failure is a value.
//
// These tests never boot a worker: the bridge is a stub, which is the point —
// tools.ts is the one place in the agent track that is pure.

import { describe, expect, test } from "vite-plus/test";
import { registerAgentTools } from "../src/agent/register.ts";
import {
  CTX_SECTIONS,
  MAX_LAYER_IDS,
  MAX_LOGS,
  MAX_SCRIPT_CHARS,
  createAgentTools,
  sliceCtxApi,
  type AgentBridge,
  type RunOutcome,
} from "../src/agent/tools.ts";

function outcome(overrides: Partial<RunOutcome> = {}): RunOutcome {
  return {
    runId: "run-1",
    status: "ok",
    logs: [],
    layerIds: [],
    stacItems: 0,
    elapsedMs: 12,
    ...overrides,
  };
}

function bridge(answer: (script: string) => Promise<RunOutcome>): AgentBridge {
  return { run: (script) => answer(script), cancel: () => {} };
}

const options = { signal: new AbortController().signal };

describe("the two tools", () => {
  test("are exactly run_script and get_ctx_api", () => {
    const tools = createAgentTools(bridge(async () => outcome()));
    expect(tools.map((tool) => tool.name)).toEqual(["run_script", "get_ctx_api"]);
  });

  test("run_script requires a script of at most MAX_SCRIPT_CHARS", () => {
    const [run] = createAgentTools(bridge(async () => outcome()));
    const schema = run.inputSchema as {
      required: string[];
      properties: { script: { type: string; maxLength: number } };
    };
    expect(schema.required).toEqual(["script"]);
    expect(schema.properties.script.maxLength).toBe(MAX_SCRIPT_CHARS);
  });

  test("get_ctx_api offers every implemented section", () => {
    const [, api] = createAgentTools(bridge(async () => outcome()));
    const schema = api.inputSchema as { properties: { section: { enum: string[] } } };
    expect(schema.properties.section.enum).toEqual([
      "stac",
      "raster",
      "map",
      "run",
      "plugin",
      "openeo",
    ]);
    expect(schema.properties.section.enum).toEqual([...CTX_SECTIONS]);
  });

  test("annotations say run_script writes and get_ctx_api only reads", () => {
    const [run, api] = createAgentTools(bridge(async () => outcome()));
    expect(run.annotations?.readOnlyHint).toBe(false);
    expect(run.annotations?.untrustedContentHint).toBe(true);
    expect(api.annotations?.readOnlyHint).toBe(true);
  });
});

describe("run_script", () => {
  test("answers with the bridge outcome, capped", async () => {
    const [run] = createAgentTools(
      bridge(async () =>
        outcome({
          logs: Array.from({ length: MAX_LOGS + 5 }, (_, index) => `line ${index}`),
          layerIds: Array.from({ length: MAX_LAYER_IDS + 3 }, (_, index) => `layer-${index}`),
          stacItems: 1,
        }),
      ),
    );
    const result = (await run.execute({ script: "1 + 2" }, options)) as RunOutcome;
    expect(result.status).toBe("ok");
    expect(result.logs).toHaveLength(MAX_LOGS);
    expect(result.logs.at(-1)).toBe(`line ${MAX_LOGS + 4}`);
    expect(result.layerIds).toHaveLength(MAX_LAYER_IDS);
  });

  test("a bridge failure is status:error, never a rejection", async () => {
    const [run] = createAgentTools(
      bridge(async () => {
        throw new Error("the run is already going");
      }),
    );
    const result = (await run.execute({ script: "x" }, options)) as RunOutcome;
    expect(result.status).toBe("error");
    expect(result.error).toBe("the run is already going");
  });

  test("refuses an empty or oversized script without calling the bridge", async () => {
    let called = false;
    const [run] = createAgentTools(
      bridge(async () => {
        called = true;
        return outcome();
      }),
    );
    const empty = (await run.execute({ script: "   " }, options)) as RunOutcome;
    const large = (await run.execute(
      { script: "a".repeat(MAX_SCRIPT_CHARS + 1) },
      options,
    )) as RunOutcome;
    expect(empty.status).toBe("error");
    expect(large.status).toBe("error");
    expect(called).toBe(false);
  });

  test("an already-aborted signal answers cancelled without starting", async () => {
    let called = false;
    const [run] = createAgentTools(
      bridge(async () => {
        called = true;
        return outcome();
      }),
    );
    const controller = new AbortController();
    controller.abort();
    const result = (await run.execute(
      { script: "x" },
      { signal: controller.signal },
    )) as RunOutcome;
    expect(result.status).toBe("cancelled");
    expect(called).toBe(false);
  });

  test("passes the tool's signal through to the bridge", async () => {
    let seen: AbortSignal | undefined;
    const controller = new AbortController();
    const [run] = createAgentTools({
      run: async (_script, _onLog, signal) => {
        seen = signal;
        return outcome({ status: "cancelled" });
      },
      cancel: () => {},
    });
    const result = (await run.execute(
      { script: "x" },
      { signal: controller.signal },
    )) as RunOutcome;
    expect(seen).toBe(controller.signal);
    expect(result.status).toBe("cancelled");
  });
});

describe("get_ctx_api", () => {
  test("returns the whole reference when no section is asked for", () => {
    const [, api] = createAgentTools(bridge(async () => outcome()));
    const result = api.execute({}, options) as { text: string };
    expect(result.text).toContain("ctx.stac");
    expect(result.text).toContain("ctx.openeo");
  });

  test("slices from the ctx.<section> heading to the next one", () => {
    const stac = sliceCtxApi("stac");
    expect(stac.startsWith("## 2.")).toBe(true);
    expect(stac).toContain("search(q:");
    // §2's status note points at `ctx.raster.window(item)` on purpose, so cut at
    // the next heading rather than at another section's name.
    expect(stac).not.toContain("## 3.");
  });

  test("plugin shares the ctx.run heading", () => {
    const plugin = sliceCtxApi("plugin");
    expect(plugin).toContain("ctx.plugin");
    expect(plugin.startsWith("## 5.")).toBe(true);
  });

  test("every offered section slices to its own heading, not the whole doc", () => {
    // sliceCtxApi answers an unknown section with the whole doc, so a section
    // the doc renamed would still look served — assert the slice is a section.
    const all = sliceCtxApi();
    for (const section of CTX_SECTIONS) {
      const slice = sliceCtxApi(section);
      expect(slice, section).not.toBe(all);
      expect(slice.startsWith("## "), section).toBe(true);
      expect(slice, section).toContain(`ctx.${section}`);
    }
    // The raster section is why this list exists: writeCOG/open/readBand/stats
    // are script surface an agent must be able to find by section.
    const raster = sliceCtxApi("raster");
    for (const member of ["window", "load", "open", "readBand", "stats", "writeCOG"]) {
      expect(raster, member).toContain(member);
    }
    expect(raster).not.toContain("ctx.openeo");
  });

  test("an unknown section falls back to the whole document", () => {
    const all = sliceCtxApi();
    expect(sliceCtxApi("nope")).toBe(all);
    expect(sliceCtxApi("constructor")).toBe(all);
  });
});

describe("registerAgentTools", () => {
  test("registers both tools and unregisters them on abort", async () => {
    const registered: { name: string; signal?: AbortSignal }[] = [];
    const doc = {
      modelContext: {
        async registerTool(tool: { name: string }, options?: { signal?: AbortSignal }) {
          registered.push({ name: tool.name, signal: options?.signal });
        },
      },
    } as unknown as { modelContext: WebMCP.ModelContext };

    const unregister = await registerAgentTools(
      bridge(async () => outcome()),
      doc,
    );
    expect(registered.map(({ name }) => name)).toEqual(["run_script", "get_ctx_api"]);
    expect(registered[0].signal?.aborted).toBe(false);

    unregister();
    expect(registered.every(({ signal }) => signal?.aborted === true)).toBe(true);
  });

  test("resolves to a no-op when the platform has no tool surface", async () => {
    const unregister = await registerAgentTools(
      bridge(async () => outcome()),
      {},
    );
    expect(typeof unregister).toBe("function");
    expect(() => unregister()).not.toThrow();
  });
});
