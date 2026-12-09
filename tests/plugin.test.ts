// ctx.plugin — the WASI host (docs/ctx-api.md §5, research/wasi-plugin-contract.md).
//
// Two layers, like the kernel tests:
//
//  * the API rules against a fake runner: name resolution, the pluginStarted
//    signal, stdout merging, provenance;
//  * the real host, executed with a real wasm32-wasip1 module. The module is
//    geolibre-cli.wasm from node_modules — a genuinely independent guest that
//    happens to speak the same contract (argv "plugin", tool, ...; /work
//    preopen), so the VFS, the exit code and the harvest are all exercised
//    without needing a Rust toolchain in CI.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { createPluginApi, type PluginRuntime } from "../src/worker/runner/plugin-api.ts";
import { runPlugin, type PluginOutcome } from "../src/worker/runner/plugin.ts";
import type { LogApi } from "../src/editor/ctx.d.ts";
import type { FromWorker } from "../src/worker/protocol.ts";

const log: LogApi = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  progress: () => {},
};

const COG = (values: number[], size = 4): Promise<ArrayBuffer> =>
  (async () => {
    const lib = await import("geolibre-wasm");
    await lib.default({
      module_or_path: await readFile("node_modules/geolibre-wasm/geolibre_wasm_bg.wasm"),
    });
    const builder = new lib.CogBuilder(size, size, 1);
    builder.set_epsg(4326);
    builder.set_geo_transform([4.0, 0.01, 0, 52.0, 0, -0.01]);
    builder.set_nodata(-9999);
    return new Uint8Array(builder.write_f32(new Float32Array(values))).buffer;
  })();

/** The kernel CLI, used here as an arbitrary third-party plugin. */
const cliWasm = async (): Promise<ArrayBuffer> =>
  new Uint8Array(await readFile("node_modules/geolibre-wasm/geolibre-cli.wasm")).buffer;

/** Byte-exact empty module: valid wasm, no _start — the cheapest trap. */
const EMPTY_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;

function runtime(overrides: Partial<PluginRuntime> = {}): PluginRuntime {
  return {
    runId: "run-1",
    checkCancel: () => {},
    log,
    post: () => {},
    stdout: [],
    plugins: new Map(),
    ...overrides,
  };
}

function outcome(overrides: Partial<PluginOutcome> = {}): PluginOutcome {
  return { code: 0, stdout: ["hi"], stderr: [], files: new Map(), trap: null, ...overrides };
}

describe("plugin host — real wasm (§5 contract details)", () => {
  it("mounts /work, runs _start and harvests nothing but real output", async () => {
    const result = await runPlugin(await cliWasm(), {
      tool: "raster_summary_stats",
      args: ["--input=/work/in.tif"],
      input: { "in.tif": await COG(new Array<number>(16).fill(2)) },
    });

    expect(result.trap).toBeNull();
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout[0]!) as { report: string };
    expect(JSON.parse(report.report)).toMatchObject({ count: 16, mean: 2, min: 2, max: 2 });
    // The readonly input is mounted but is not plugin output.
    expect([...result.files.keys()]).toEqual([]);
  });

  it("harvests files the plugin wrote, under the name it wrote", async () => {
    const result = await runPlugin(await cliWasm(), {
      tool: "raster_calculator",
      args: [
        "--expression=('a' + 'b')",
        "--inputs=/work/a.tif,/work/b.tif",
        "--output=/work/sum.tif",
      ],
      input: {
        "a.tif": await COG(new Array<number>(16).fill(1)),
        "b.tif": await COG(new Array<number>(16).fill(2)),
      },
    });

    expect(result.trap).toBeNull();
    expect(result.code).toBe(0);
    const files = Object.fromEntries(result.files);
    expect(Object.keys(files)).toEqual(["sum.tif"]);
    // TIFF magic — the guest really wrote a raster, not an empty string.
    expect([...files["sum.tif"]!.subarray(0, 2)]).toEqual([0x49, 0x49]);
  });

  it("writes params.json into /work without reporting it as output", async () => {
    const result = await runPlugin(await cliWasm(), {
      tool: "raster_summary_stats",
      args: ["--input=/work/in.tif"],
      params: { threshold: 0.5 },
      input: { "in.tif": await COG(new Array<number>(16).fill(3)) },
    });

    expect(result.code).toBe(0);
    expect(result.files.has("params.json")).toBe(false);
  });

  it("reports a trap as an outcome, with code -1 and no throw", async () => {
    const result = await runPlugin(EMPTY_MODULE, { tool: "anything" });

    expect(result.code).toBe(-1);
    expect(result.trap).toMatch(/_start/);
    expect(result.files.size).toBe(0);
  });

  it("refuses bytes that are not a wasm module — instantiation throws, nothing runs", async () => {
    // §5's one throw: the file is not wasm at all, so no _start exists to trap
    // in. The runner lets it out; the API layer is what names it (next suite).
    const notWasm = new TextEncoder().encode("<html>404: this is not a plugin</html>").buffer;

    await expect(runPlugin(notWasm, { tool: "t" })).rejects.toThrow(/expected magic word/i);
  });

  it("rejects an input name that is a path, not a file name", async () => {
    await expect(
      runPlugin(EMPTY_MODULE, { tool: "t", input: { "../escape.bin": new ArrayBuffer(1) } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("escape") });
  });
});

describe("ctx.plugin.run — API rules", () => {
  it("resolves an uploaded plugin by name and posts pluginStarted first", async () => {
    const posted: FromWorker[] = [];
    const plugins = new Map([["ndvi.wasm", EMPTY_MODULE]]);
    const api = createPluginApi(runtime({ plugins, post: (msg) => posted.push(msg) }), {
      run: async () => outcome(),
    });

    const result = await api.run("ndvi.wasm", { tool: "ndvi" });

    expect(posted[0]).toEqual({ type: "pluginStarted", runId: "run-1", tool: "ndvi" });
    expect(result.code).toBe(0);
    expect(api.list()).toEqual(["ndvi.wasm"]);
  });

  it("names the plugins it knows when the name does not match", async () => {
    const api = createPluginApi(runtime({ plugins: new Map([["a.wasm", EMPTY_MODULE]]) }), {
      run: async () => outcome(),
    });

    await expect(api.run("b.wasm", { tool: "t" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      hint: expect.stringContaining("a.wasm"),
    });
  });

  it("requires a tool id", async () => {
    const api = createPluginApi(runtime(), { run: async () => outcome() });
    await expect(api.run(EMPTY_MODULE, {} as never)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("merges stdout into the run's console lines and copies files to ArrayBuffers", async () => {
    const rt = runtime();
    const data = new Uint8Array([1, 2, 3, 4]);
    const api = createPluginApi(rt, {
      run: async () =>
        outcome({ stdout: ["line one"], stderr: ["warn"], files: new Map([["out.tif", data]]) }),
    });

    const result = await api.run(EMPTY_MODULE, { tool: "t" });

    expect(rt.stdout).toEqual(["line one", "stderr: warn"]);
    expect(result.files["out.tif"]).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result.files["out.tif"]!)]).toEqual([1, 2, 3, 4]);
    expect(result.item.properties.processed_by).toBe("plugin");
    expect(result.item.assets["out.tif"]?.href).toBe("local://run-1/out.tif");
  });

  it("keeps a trap visible as code -1 and trap text, not as an error", async () => {
    const api = createPluginApi(runtime(), {
      run: async () => outcome({ code: 0, trap: "unreachable" }),
    });

    const result = await api.run(EMPTY_MODULE, { tool: "t" });

    expect(result).toMatchObject({ code: -1, trap: "unreachable" });
  });

  it("names a file that is not a wasm module PLUGIN_TRAP, with no result and no console noise", async () => {
    // The real host, not a seam: the bytes go through WebAssembly.instantiate.
    const rt = runtime();
    const posted: FromWorker[] = [];
    rt.post = (msg) => posted.push(msg);
    const api = createPluginApi(rt);
    const notWasm = new TextEncoder().encode("PK\u0003\u0004 a zip, perhaps").buffer;

    await expect(api.run(notWasm, { tool: "t" })).rejects.toMatchObject({
      code: "PLUGIN_TRAP",
      message: expect.stringContaining("could not be instantiated"),
      hint: expect.stringContaining("wasm32-wasip1"),
    });
    // pluginStarted precedes the throw by design (the main thread arms its
    // watchdog before a blocking call), so the signal is there; the console is not.
    expect(posted).toEqual([{ type: "pluginStarted", runId: "run-1", tool: "t" }]);
    expect(rt.stdout).toEqual([]);
  });

  it("checks cancellation before instantiating anything", async () => {
    let called = false;
    const api = createPluginApi(
      runtime({
        checkCancel: () => {
          throw Object.assign(new Error("cancelled"), { code: "CANCELED" });
        },
      }),
      {
        run: async () => {
          called = true;
          return outcome();
        },
      },
    );

    await expect(api.run(EMPTY_MODULE, { tool: "t" })).rejects.toMatchObject({
      code: "CANCELED",
    });
    expect(called).toBe(false);
  });
});
