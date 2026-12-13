// The agent tools (docs/design/ai-integration.md §7): names, schemas,
// annotations, output caps, and the rule that a failure is a value.
//
// These tests never boot a worker: the bridge is a stub, which is the point —
// tools.ts is the one place in the agent track that is pure.

import { describe, expect, test } from "vite-plus/test";
import { registerAgentTools } from "../src/agent/register.ts";
import {
  MAX_ARTIFACT_BYTES,
  MAX_LAYER_IDS,
  MAX_LOGS,
  MAX_SCRIPT_CHARS,
  createAgentTools,
  sliceCtxApi,
  type AgentBridge,
  type RunOutcome,
} from "../src/agent/tools.ts";
import type { Artifact } from "../src/map/artifacts.ts";

function outcome(overrides: Partial<RunOutcome> = {}): RunOutcome {
  return {
    runId: "run-1",
    status: "ok",
    logs: [],
    layerIds: [],
    stacItems: 0,
    elapsedMs: 12,
    artifacts: [],
    ...overrides,
  };
}

function bridge(
  answer: (script: string) => Promise<RunOutcome>,
  artifacts: Artifact[] = [],
): AgentBridge {
  return {
    run: (script) => answer(script),
    cancel: () => {},
    getArtifact: ({ runId, name, kind }) =>
      artifacts.find(
        (artifact) =>
          artifact.name === name &&
          (kind === undefined || artifact.kind === kind) &&
          (runId === undefined || artifact.runId === runId),
      ),
  };
}

function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    runId: "run-1",
    name: "ndvi-a1b2c3d4",
    kind: "png",
    mime: "image/png",
    bytes: 4,
    data: new Uint8Array([1, 2, 3, 4]).buffer,
    ...overrides,
  };
}

const options = { signal: new AbortController().signal };

describe("the three tools", () => {
  test("are exactly run_script, get_ctx_api and get_artifact", () => {
    const tools = createAgentTools(bridge(async () => outcome()));
    expect(tools.map((tool) => tool.name)).toEqual(["run_script", "get_ctx_api", "get_artifact"]);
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

  test("get_ctx_api offers the five sections", () => {
    const [, api] = createAgentTools(bridge(async () => outcome()));
    const schema = api.inputSchema as { properties: { section: { enum: string[] } } };
    expect(schema.properties.section.enum).toEqual(["stac", "run", "plugin", "openeo", "map"]);
  });

  test("annotations say run_script writes and get_ctx_api only reads", () => {
    const [run, api, get] = createAgentTools(bridge(async () => outcome()));
    expect(run.annotations?.readOnlyHint).toBe(false);
    expect(run.annotations?.untrustedContentHint).toBe(true);
    expect(api.annotations?.readOnlyHint).toBe(true);
    expect(get.annotations?.readOnlyHint).toBe(true);
    expect(get.annotations?.untrustedContentHint).toBe(true);
  });
});

describe("run_script", () => {
  test("answers with the bridge outcome, capped", async () => {
    const descriptors = [artifact()].map(({ data: _data, runId: _runId, ...rest }) => rest);
    const [run] = createAgentTools(
      bridge(async () =>
        outcome({
          logs: Array.from({ length: MAX_LOGS + 5 }, (_, index) => `line ${index}`),
          layerIds: Array.from({ length: MAX_LAYER_IDS + 3 }, (_, index) => `layer-${index}`),
          stacItems: 1,
          artifacts: descriptors,
        }),
      ),
    );
    const result = (await run.execute({ script: "1 + 2" }, options)) as RunOutcome;
    expect(result.status).toBe("ok");
    expect(result.logs).toHaveLength(MAX_LOGS);
    expect(result.logs.at(-1)).toBe(`line ${MAX_LOGS + 4}`);
    expect(result.layerIds).toHaveLength(MAX_LAYER_IDS);
    expect(result.artifacts).toEqual(descriptors);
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
      getArtifact: () => undefined,
    });
    const result = (await run.execute(
      { script: "x" },
      { signal: controller.signal },
    )) as RunOutcome;
    expect(seen).toBe(controller.signal);
    expect(result.status).toBe("cancelled");
  });
});

describe("get_artifact", () => {
  test("returns the artifact as base64, with its name, mime and byte count", async () => {
    const png = artifact({ name: "ndvi-a1b2c3d4" });
    const tools = createAgentTools(bridge(async () => outcome(), [png]));
    const get = tools[2];
    const result = (await get.execute({ name: "ndvi-a1b2c3d4" }, options)) as {
      name: string;
      mime: string;
      bytes: number;
      base64: string;
    };
    expect(result).toEqual({
      name: "ndvi-a1b2c3d4",
      mime: "image/png",
      bytes: 4,
      base64: "AQIDBA==",
    });
    expect([...Buffer.from(result.base64, "base64")]).toEqual([1, 2, 3, 4]);
  });

  test("the 4 MiB cap is a seam a test can lower", async () => {
    expect(MAX_ARTIFACT_BYTES).toBe(4 * 1024 * 1024);
    const over = artifact({ bytes: 10, data: new Uint8Array(10).buffer });
    const tools = createAgentTools(
      bridge(async () => outcome(), [over]),
      {
        maxArtifactBytes: 4,
      },
    );
    const result = (await tools[2].execute({ name: over.name }, options)) as { error?: string };
    expect(result.error).toContain("10 bytes");
    expect(result.error).toContain("page download");
  });

  test("an unknown name or run is an error, never a throw", async () => {
    const tools = createAgentTools(bridge(async () => outcome(), [artifact()]));
    const missing = (await tools[2].execute({ name: "nope" }, options)) as { error?: string };
    const wrongRun = (await tools[2].execute(
      { runId: "run-2", name: "ndvi-a1b2c3d4" },
      options,
    )) as { error?: string };
    expect(missing.error).toContain("nope");
    expect(wrongRun.error).toContain("run-2");
  });

  test("kind disambiguates a raster from its provenance Item", async () => {
    const png = artifact({ name: "ndvi-a1b2c3d4" });
    const json = artifact({
      name: "ndvi-a1b2c3d4",
      kind: "stac-item",
      mime: "application/geo+json",
      data: new TextEncoder().encode("{}").buffer,
      bytes: 2,
    });
    const tools = createAgentTools(bridge(async () => outcome(), [png, json]));
    const result = (await tools[2].execute(
      { name: "ndvi-a1b2c3d4", kind: "stac-item" },
      options,
    )) as { mime?: string; base64?: string };
    expect(result.mime).toBe("application/geo+json");
    expect(Buffer.from(result.base64 ?? "", "base64").toString()).toBe("{}");
  });

  test("an omitted runId is handed to the bridge for latest-Run resolution", async () => {
    let seen: string | undefined | null = null;
    const tools = createAgentTools({
      run: async () => outcome(),
      cancel: () => {},
      getArtifact: ({ runId }) => {
        seen = runId;
        return artifact();
      },
    });
    await tools[2].execute({ name: "ndvi-a1b2c3d4" }, options);
    expect(seen).toBeUndefined();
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
    expect(stac).not.toContain("ctx.raster");
  });

  test("plugin shares the ctx.run heading", () => {
    const plugin = sliceCtxApi("plugin");
    expect(plugin).toContain("ctx.plugin");
    expect(plugin.startsWith("## 5.")).toBe(true);
  });

  test("an unknown section falls back to the whole document", () => {
    const all = sliceCtxApi();
    expect(sliceCtxApi("nope")).toBe(all);
    expect(sliceCtxApi("constructor")).toBe(all);
  });
});

describe("registerAgentTools", () => {
  test("registers all three tools and unregisters them on abort", async () => {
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
    expect(registered.map(({ name }) => name)).toEqual([
      "run_script",
      "get_ctx_api",
      "get_artifact",
    ]);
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
