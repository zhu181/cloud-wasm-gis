// ctx.run — the curated kernel surface (docs/ctx-api.md §5, §10.7). Two layers:
//
//  * the wrapper rules, tested against a fake kernel: the allowlist, the
//    --output injection, the empty-harvest guard, error normalisation;
//  * the real kernel, tested once end-to-end on two 16x16 COGs, plus the drift
//    guard that the static summaries ARE the kernel's own manifest summaries.
//
// The real kernel loads its wasm from public/vendor (scripts/vendor-wasm.mjs),
// which a worker fetches. Tests load the same bytes from node_modules and hand
// them to the loader seam, so no HTTP is involved.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import {
  createRunApi,
  V1_TOOLS,
  V1_TOOL_SUMMARIES,
  type Kernel,
  type KernelRuntime,
} from "../src/worker/runner/kernel.ts";
import type { CtxError } from "../src/worker/runner/errors.ts";
import type { LogApi } from "../src/editor/ctx.d.ts";

function runtime(overrides: Partial<KernelRuntime> = {}): KernelRuntime {
  const log: LogApi = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    progress: () => {},
  };
  return { checkCancel: () => {}, log, runId: "run-1", ...overrides };
}

interface Call {
  tool: string;
  args: string[];
  input: string[];
}

/** A stand-in for tools.runTool that records calls and answers from a table. */
function fakeKernel(answer: (call: Call) => Awaited<ReturnType<Kernel["runTool"]>>) {
  const calls: Call[] = [];
  const kernel: Kernel = {
    async runTool(tool, opts) {
      const call = {
        tool,
        args: opts.args ?? [],
        input: Object.keys(opts.input ?? {}),
      };
      calls.push(call);
      return answer(call);
    },
    async listManifests() {
      return [];
    },
  };
  return { kernel, calls, load: async () => kernel };
}

const ok = (files: Record<string, Uint8Array> = { "out.tif": new Uint8Array(4) }) => ({
  exitCode: 0,
  stdout: ["done"],
  files,
});

describe("ctx.run.tool — wrapper rules (§10.7)", () => {
  it("rejects an id outside the allowlist without loading the kernel", async () => {
    let loaded = false;
    const api = createRunApi(runtime(), {
      load: async () => {
        loaded = true;
        return fakeKernel(() => ok()).kernel;
      },
    });
    await expect(api.tool("gdal_fill_depressions" as never)).rejects.toMatchObject({
      code: "UNSUPPORTED",
      message: expect.stringContaining("gdal_fill_depressions"),
    });
    expect(loaded).toBe(false);
  });

  it("injects --output for a file-producing tool and keeps a caller's own --output", async () => {
    const { kernel, calls, load } = fakeKernel(() => ok());
    const api = createRunApi(runtime(), { load });

    await api.tool("reproject_raster", { args: ["--input=/work/in.tif", "--epsg=3857"] });
    await api.tool("reproject_raster", {
      args: ["--input=/work/in.tif", "--epsg=3857", "--output=/work/mine.tif"],
    });

    expect(calls[0]!.args).toContain("--output=/work/reproject_raster.tif");
    expect(calls[1]!.args).toContain("--output=/work/mine.tif");
    expect(calls[1]!.args.filter((arg) => arg.startsWith("--output"))).toHaveLength(1);
    expect(kernel).toBeDefined();
  });

  it("does not inject --output for raster_summary_stats (it prints, it does not write)", async () => {
    const { calls, load } = fakeKernel(() => ({ exitCode: 0, stdout: ["mean: 1"], files: {} }));
    const api = createRunApi(runtime(), { load });

    const result = await api.tool("raster_summary_stats", { args: ["--input=/work/in.tif"] });

    expect(calls[0]!.args).toEqual(["--input=/work/in.tif"]);
    expect(result.stdout).toEqual(["mean: 1"]);
    expect(result.files).toEqual({});
  });

  it("returns bytes, stdout and a provenance item with local:// asset hrefs", async () => {
    const { load } = fakeKernel(() => ok({ "clipped.tif": new Uint8Array([1, 2, 3]) }));
    const api = createRunApi(runtime(), { load });

    const result = await api.tool("clip_raster_to_polygon", { args: ["--input=/work/a.tif"] });

    expect(result.exitCode).toBe(0);
    expect([...new Uint8Array(result.files["clipped.tif"]!)]).toEqual([1, 2, 3]);
    expect(result.item.properties.processed_by).toBe("local");
    expect(result.item.properties.tool).toBe("clip_raster_to_polygon");
    expect(result.item.assets["clipped.tif"]!.href).toBe("local://run-1/clipped.tif");
  });

  it("maps a non-zero exit to TOOL_FAILED with the last stdout line as the hint", async () => {
    const { load } = fakeKernel(() => ({
      exitCode: 1,
      stdout: ["reading input", "execution error: failed reading inputs[0] raster"],
      files: {},
    }));
    const api = createRunApi(runtime(), { load });

    const error = (await api.tool("reproject_raster").catch((e: CtxError) => e)) as CtxError;
    expect(error.code).toBe("TOOL_FAILED");
    expect(error.hint).toBe("execution error: failed reading inputs[0] raster");
    expect(error.cause).toContain("reading input");
  });

  it("maps a guest trap (a bare string from the kernel) to TOOL_FAILED", async () => {
    const { load } = fakeKernel(() => {
      throw "runtime wasm trap at 0x1";
    });
    const api = createRunApi(runtime(), { load });

    const error = (await api.tool("reproject_raster").catch((e: CtxError) => e)) as CtxError;
    expect(error.code).toBe("TOOL_FAILED");
    expect(error.message).toBe("runtime wasm trap at 0x1");
  });

  it("throws EMPTY_RESULT when a file-producing tool harvests nothing", async () => {
    const { load } = fakeKernel(() => ({ exitCode: 0, stdout: ["ok, 0 features"], files: {} }));
    const api = createRunApi(runtime(), { load });

    await expect(api.tool("clip_raster_to_polygon")).rejects.toMatchObject({
      code: "EMPTY_RESULT",
      hint: expect.stringContaining("--output"),
    });
  });

  it("checks for cancellation before the tool call and after it returns", async () => {
    const { load } = fakeKernel(() => ok());
    let calls = 0;
    const api = createRunApi(
      runtime({
        checkCancel: () => {
          calls += 1;
          if (calls > 1) throw new Error("cancelled");
        },
      }),
      { load },
    );

    await expect(api.tool("reproject_raster")).rejects.toThrow("cancelled");
    expect(calls).toBe(2); // once before the call, once before the result resolves
  });

  it("lists the allowlist with summaries", async () => {
    const { load } = fakeKernel(() => ok());
    const api = createRunApi(runtime(), { load });
    const tools = await api.listTools();
    expect(tools.map((tool) => tool.id)).toEqual([...V1_TOOLS]);
    expect(tools[0]!.summary).toBe(V1_TOOL_SUMMARIES.raster_calculator);
  });
});

describe("ctx.run.rasterCalculator", () => {
  it("writes each input under /work/<name>.tif and flags ignored georeferencing", async () => {
    const { calls, load } = fakeKernel(() => ok({ "ndvi.tif": new Uint8Array([7]) }));
    const warnings: string[] = [];
    const api = createRunApi(
      runtime({
        log: {
          debug: () => {},
          info: () => {},
          warn: (message: string) => warnings.push(message),
          error: () => {},
          progress: () => {},
        },
      }),
      { load },
    );

    const result = await api.rasterCalculator({
      expression: "('nir' - 'red') / ('nir' + 'red')",
      inputs: { nir: new ArrayBuffer(1), red: new ArrayBuffer(1) },
      output: "ndvi.tif",
      epsg: 4326,
    });

    expect(calls[0]!.tool).toBe("raster_calculator");
    expect(calls[0]!.input).toEqual(["nir.tif", "red.tif"]);
    expect(calls[0]!.args).toContain("--inputs=/work/nir.tif,/work/red.tif");
    expect(calls[0]!.args).toContain("--output=/work/ndvi.tif");
    expect([...new Uint8Array(result.data)]).toEqual([7]);
    expect(result.bytes).toBe(1);
    expect(warnings[0]).toContain("epsg/transform/nodata are ignored");
  });

  it("rejects an empty input map with INVALID_INPUT", async () => {
    const api = createRunApi(runtime(), { load: async () => fakeKernel(() => ok()).kernel });
    await expect(api.rasterCalculator({ expression: "1", inputs: {} })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });
});

// ---------------------------------------------------------------------------
// The real kernel, once. This is what keeps the allowlist honest: an id the
// shipped wasm does not carry, or a summary that drifted, fails here.
// ---------------------------------------------------------------------------

async function realKernel(): Promise<{
  kernel: Kernel;
  bytes: (name: string) => Promise<Uint8Array>;
}> {
  const dir = new URL("../node_modules/geolibre-wasm/", import.meta.url);
  const lib = await import("geolibre-wasm");
  const tools = await import("geolibre-wasm/tools");
  const libBytes = new Uint8Array(await readFile(new URL("geolibre_wasm_bg.wasm", dir)));
  const cliBytes = new Uint8Array(await readFile(new URL("geolibre-cli.wasm", dir)));
  await lib.default({ module_or_path: libBytes });
  await tools.initTools(cliBytes);
  return {
    kernel: {
      runTool: tools.runTool as unknown as Kernel["runTool"],
      listManifests: tools.listManifests as unknown as Kernel["listManifests"],
    },
    bytes: async (name) => new Uint8Array(await readFile(new URL(name, dir))),
  };
}

describe("the shipped kernel", () => {
  // Booting the 3.6 MB wasm in a cold runner is 5–6 s under parallel load
  // (issue #24): the assertion is about the kernel's contents, not about speed,
  // so it gets a budget that does not turn a slow machine into a red build.
  it("carries every allowlisted id with the summary we claim", { timeout: 30_000 }, async () => {
    const { kernel } = await realKernel();
    const manifests = await kernel.listManifests();
    const byId = new Map(manifests.map((manifest) => [manifest.id, manifest.summary]));

    for (const id of V1_TOOLS) {
      expect(byId.has(id), `${id} is not in the shipped kernel`).toBe(true);
      expect(byId.get(id)).toBe(V1_TOOL_SUMMARIES[id]);
    }
  });

  it("computes NDVI from two COGs end-to-end (geolibre-wasm 1.9.0)", async () => {
    const { kernel } = await realKernel();
    const lib = await import("geolibre-wasm");

    const cog = (values: number[]): ArrayBuffer => {
      const builder = new lib.CogBuilder(4, 4, 1);
      builder.set_epsg(4326);
      builder.set_geo_transform([4.0, 0.01, 0, 52.0, 0, -0.01]);
      builder.set_nodata(-9999);
      return new Uint8Array(builder.write_f32(new Float32Array(values))).buffer;
    };

    const api = createRunApi(runtime(), { load: async () => kernel });
    const result = await api.rasterCalculator({
      expression: "('nir' - 'red') / ('nir' + 'red')",
      inputs: {
        nir: cog(new Array<number>(16).fill(0.4)),
        red: cog(new Array<number>(16).fill(0.1)),
      },
    });

    const bytes = new Uint8Array(result.data);
    const reader = new lib.GeoTiffReader(bytes);
    const ndvi = reader.read_band_f64(0);
    reader.free();
    expect(ndvi.length).toBe(16);
    expect(ndvi[0]).toBeCloseTo(0.6, 6);
    expect(result.item?.properties.tool).toBe("raster_calculator");
    expect(Object.keys(result.item?.assets ?? {})).toEqual(["calculator.tif"]);
  });
});
