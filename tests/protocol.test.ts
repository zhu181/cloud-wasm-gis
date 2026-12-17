// Protocol contract tests (docs/worker-protocol.md §2): message shapes,
// transferability, and the serial-run/cancel behaviour of the worker bus.
import { describe, expect, it, vi } from "vite-plus/test";
import { createWorkerBus, resultItem } from "../src/worker/script-worker.ts";
import {
  collectBuffers,
  type FromWorker,
  type LayerPayload,
  type StacItem,
  type ToWorker,
} from "../src/worker/protocol.ts";

function stacItem(): StacItem {
  return {
    type: "Feature",
    id: "S2_TEST",
    collection: "sentinel-2-l2a",
    bbox: [0, 0, 1, 1],
    geometry: null,
    properties: { datetime: "2024-07-01T00:00:00Z", processed_by: "stac" },
    assets: {},
  };
}

describe("protocol message union (worker-protocol.md §2)", () => {
  it("accepts every ToWorker shape", () => {
    const messages: ToWorker[] = [
      { type: "init", accessToken: null, backendUrl: null },
      { type: "init", accessToken: "tok", backendUrl: null },
      { type: "openEOConnect", runId: "r1", token: "tok" },
      { type: "run", runId: "r1", code: "1" },
      { type: "cancel", runId: "r1" },
      { type: "layerAdded", runId: "r1", layerRequestId: "L1", layerId: "lyr_1" },
      { type: "fitDone", runId: "r1", fitRequestId: "F1" },
    ];
    expect(messages).toHaveLength(7);
  });

  it("accepts every FromWorker shape", () => {
    const cogPayload: LayerPayload = { kind: "cog", bytes: new ArrayBuffer(8) };
    const messages: FromWorker[] = [
      { type: "ready", protocol: 1 },
      { type: "progress", runId: "r1", fraction: 0.5 },
      { type: "progress", runId: "r1", fraction: 0.5, label: "search" },
      { type: "log", runId: "r1", level: "info", message: "hi" },
      { type: "log", runId: "r1", level: "warn", message: "hi", data: { a: 1 } },
      {
        type: "layer",
        runId: "r1",
        layerRequestId: "L1",
        payload: cogPayload,
        item: stacItem(),
        name: "NDVI",
      },
      {
        type: "layer",
        runId: "r1",
        layerRequestId: "L1",
        payload: { kind: "geojson", fc: { type: "FeatureCollection", features: [] } },
        item: stacItem(),
        name: "aoi",
        style: {},
      },
      { type: "fit", runId: "r1", fitRequestId: "F1", bbox: [0, 0, 1, 1] },
      {
        type: "fit",
        runId: "r1",
        fitRequestId: "F2",
        bbox: [6, 46, 7, 47],
        padding: 0,
        maxZoom: 12,
      },
      { type: "result", runId: "r1", item: stacItem(), stdout: [], durationMs: 1 },
      { type: "error", runId: "r1", error: { code: "INTERNAL", message: "x" } },
      {
        type: "error",
        runId: "r1",
        error: { code: "NETWORK", message: "x", hint: "y", cause: "z" },
      },
    ];
    expect(messages).toHaveLength(12);
  });
});

describe("collectBuffers (transferability)", () => {
  it("lists every ArrayBuffer reachable from a layer message", () => {
    const bytes = new ArrayBuffer(4);
    const msg: FromWorker = {
      type: "layer",
      runId: "r1",
      layerRequestId: "L1",
      payload: { kind: "cog", bytes },
      item: stacItem(),
      name: "NDVI",
    };
    expect(collectBuffers(msg)).toEqual([bytes]);
    const png = new ArrayBuffer(4);
    const pngMsg: FromWorker = {
      type: "layer",
      runId: "r1",
      layerRequestId: "L1",
      payload: { kind: "png", png, bbox: [0, 0, 1, 1] },
      item: stacItem(),
      name: "NDVI",
    };
    expect(collectBuffers(pngMsg)).toEqual([png]);
  });

  it("returns nothing for clone-only messages", () => {
    expect(collectBuffers({ type: "progress", runId: "r1", fraction: 0.1 })).toEqual([]);
    expect(
      collectBuffers({
        type: "result",
        runId: "r1",
        item: stacItem(),
        stdout: ["a"],
        durationMs: 3,
      }),
    ).toEqual([]);
    expect(
      collectBuffers({ type: "error", runId: "r1", error: { code: "DECODE", message: "x" } }),
    ).toEqual([]);
  });

  it("never lets a typed-array view cross the boundary", () => {
    const view = new Float64Array(4);
    const bad = {
      type: "layer",
      runId: "r1",
      layerRequestId: "L1",
      payload: { kind: "cog", bytes: view },
      item: stacItem(),
      name: "NDVI",
    } as unknown as FromWorker;
    expect(() => collectBuffers(bad)).toThrow(/typed-array view/);
    const dataView = { data: new DataView(new ArrayBuffer(8)) };
    expect(() => collectBuffers(dataView)).toThrow(/typed-array view/);
  });
});

describe("worker→main transfer (worker-protocol.md §2)", () => {
  interface Posted {
    msg: FromWorker;
    transfer?: Transferable[];
  }

  /** Drives the real worker bus; the stand-in for the worker scope's
   *  postMessage records the call, transfers like the real boundary (which
   *  detaches the sender's buffer), and acks layers so addLayer resolves. */
  function recordingBus(): { posted: Posted[]; bus: ReturnType<typeof createWorkerBus> } {
    const posted: Posted[] = [];
    const bus = createWorkerBus((msg, transfer) => {
      posted.push({ msg, transfer });
      structuredClone(msg, { transfer: transfer ?? [] });
      if (msg.type === "layer") {
        bus.handle({
          type: "layerAdded",
          runId: msg.runId,
          layerRequestId: msg.layerRequestId,
          layerId: `lyr_${msg.layerRequestId}`,
        });
      }
    });
    return { posted, bus };
  }

  it("posts a cog layer's bytes in the transfer list", async () => {
    const { posted, bus } = recordingBus();
    bus.handle({
      type: "run",
      runId: "r-cog",
      code: 'await ctx.map.addLayer("cog", new ArrayBuffer(8));',
    });
    await vi.waitFor(() =>
      expect(posted.some((p) => p.msg.type === "result" && p.msg.runId === "r-cog")).toBe(true),
    );

    const layer = posted.find((p) => p.msg.type === "layer" && p.msg.runId === "r-cog")!;
    const payload = (layer.msg as Extract<FromWorker, { type: "layer" }>).payload;
    if (payload.kind !== "cog") throw new Error(`expected a cog payload, got ${payload.kind}`);
    expect(layer.transfer).toBeDefined();
    expect(layer.transfer).toHaveLength(1);
    expect(layer.transfer![0]).toBe(payload.bytes);
  });

  it("posts a png layer's encoded bytes in the transfer list", async () => {
    const { posted, bus } = recordingBus();
    bus.handle({
      type: "run",
      runId: "r-png",
      code:
        'await ctx.map.addLayer("png", ' +
        "{ values: new Float64Array([0, 1, 2, 3]), width: 2, height: 2 }, " +
        "{ bbox: [0, 0, 1, 1] });",
    });
    await vi.waitFor(() =>
      expect(posted.some((p) => p.msg.type === "result" && p.msg.runId === "r-png")).toBe(true),
    );

    const layer = posted.find((p) => p.msg.type === "layer" && p.msg.runId === "r-png")!;
    const payload = (layer.msg as Extract<FromWorker, { type: "layer" }>).payload;
    if (payload.kind !== "png") throw new Error(`expected a png payload, got ${payload.kind}`);
    expect(layer.transfer).toBeDefined();
    expect(layer.transfer).toHaveLength(1);
    expect(layer.transfer![0]).toBe(payload.png);
  });

  it("consumes the script's buffer and refuses a second draw with a named error", async () => {
    const { posted, bus } = recordingBus();
    bus.handle({
      type: "run",
      runId: "r-reuse",
      code: `
const bytes = new ArrayBuffer(8);
await ctx.map.addLayer("first", bytes);
ctx.log.info("after " + bytes.byteLength);
try {
  await ctx.map.addLayer("second", bytes);
  ctx.log.info("second drawn");
} catch (e) {
  ctx.log.info("second failed " + e.code + ": " + e.message);
}
`,
    });
    await vi.waitFor(() =>
      expect(posted.some((p) => p.msg.type === "result" && p.msg.runId === "r-reuse")).toBe(true),
    );

    const lines = posted.flatMap((p) =>
      p.msg.type === "log" && p.msg.runId === "r-reuse" ? [p.msg.message] : [],
    );
    expect(lines).toContain("after 0");
    expect(lines).toContain(
      "second failed INVALID_INPUT: these bytes were already handed to addLayer; load them again",
    );
    expect(posted.filter((p) => p.msg.type === "layer")).toHaveLength(1);
  });

  it("normalises buffers and views in log data, so none is detached", async () => {
    const { posted, bus } = recordingBus();
    bus.handle({
      type: "run",
      runId: "r-log-data",
      code: `
const values = new Float64Array([1.5, 2.5]);
const buffer = new Uint8Array([3, 4]).buffer;
ctx.log.info("typed", { values });
ctx.log.info("buffer", { buffer });
ctx.log.info("after " + values.length + "/" + buffer.byteLength);
`,
    });
    await vi.waitFor(() =>
      expect(posted.some((p) => p.msg.type === "result" && p.msg.runId === "r-log-data")).toBe(
        true,
      ),
    );

    const logs = posted.filter((p) => p.msg.type === "log" && p.msg.runId === "r-log-data");
    const data = (message: string): unknown => {
      const entry = logs.find((p) => p.msg.type === "log" && p.msg.message === message);
      if (entry === undefined || entry.msg.type !== "log") throw new Error(`no log "${message}"`);
      return entry.msg.data;
    };
    expect(data("typed")).toEqual({ values: [1.5, 2.5] });
    expect(data("buffer")).toEqual({ buffer: [3, 4] });
    expect(logs.some((p) => p.msg.type === "log" && p.msg.message === "after 2/2")).toBe(true);
    expect(posted.every((p) => p.msg.type !== "log" || p.transfer === undefined)).toBe(true);
  });

  it("a view inside a layer message still throws through the post path", async () => {
    const { posted, bus } = recordingBus();
    // A public addLayer cannot put a view in LayerPayload itself (map.ts renders
    // PNG values and requires whole buffers), so the view rides in the message's
    // provenance Item — the same collectBuffers walk the post performs.
    bus.handle({
      type: "run",
      runId: "r-view",
      code: `
await ctx.map.addLayer("NDVI", new ArrayBuffer(8), {
  bbox: [0, 0, 1, 1],
  item: {
    type: "Feature", id: "local://view", collection: "local",
    bbox: [0, 0, 1, 1], geometry: null,
    properties: { datetime: "2026-01-01T00:00:00Z", processed_by: "local", values: new Float64Array([1, 2]) },
    assets: {},
  },
});
`,
    });
    await vi.waitFor(() =>
      expect(posted.some((p) => p.msg.type === "error" && p.msg.runId === "r-view")).toBe(true),
    );
    const error = posted.find((p) => p.msg.type === "error" && p.msg.runId === "r-view");
    if (error === undefined || error.msg.type !== "error") throw new Error("no error posted");
    expect(error.msg.error.message).toMatch(
      /typed-array view \(Float64Array\) at the protocol boundary/,
    );
    expect(posted.filter((p) => p.msg.type === "layer")).toHaveLength(0);
  });
});

describe("worker bus (serial runs, cancel, terminal messages)", () => {
  it("rejects a second run while one is active", () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({ type: "run", runId: "a", code: "await new Promise(() => {});" });
    bus.handle({ type: "run", runId: "b", code: "1" });
    expect(out).toEqual([
      {
        type: "error",
        runId: "b",
        error: {
          code: "INTERNAL",
          message: "a run is already active",
          hint: "a run is already active",
        },
      },
    ]);
  });

  it("cancels cooperatively and reports CANCELED", async () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({
      type: "run",
      runId: "a",
      code: "while (true) { ctx.checkCancel(); await new Promise((r) => setTimeout(r, 1)); }",
    });
    await new Promise((r) => setTimeout(r, 20));
    bus.handle({ type: "cancel", runId: "a" });
    await vi.waitFor(() => {
      expect(
        out.some((m) => m.type === "error" && m.runId === "a" && m.error.code === "CANCELED"),
      ).toBe(true);
    });
  });

  it("reports results with a normalised item", async () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({ type: "run", runId: "a", code: "ctx.log.info('hello'); 42" });
    await vi.waitFor(() =>
      expect(out.some((m) => m.type === "result" && m.runId === "a")).toBe(true),
    );
    const result = out.find((m) => m.type === "result")! as Extract<FromWorker, { type: "result" }>;
    expect(result.item.id).toBe("run-a");
    expect(result.item.properties.processed_by).toBe("local");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("normalises an already-shaped STAC item unchanged", () => {
    const item = stacItem();
    expect(resultItem("r1", item)).toBe(item);
  });

  it("maps script throws through toCtxError", async () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({ type: "run", runId: "a", code: "throw new Error('boom')" });
    await vi.waitFor(() =>
      expect(out.some((m) => m.type === "error" && m.runId === "a")).toBe(true),
    );
    const error = out.find((m) => m.type === "error")! as Extract<FromWorker, { type: "error" }>;
    expect(error.error.code).toBe("INTERNAL");
    expect(error.error.message).toBe("boom");
  });

  it("sandbox blocks fetch and eval with a pointing error", async () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({ type: "run", runId: "a", code: "fetch('https://example.com')" });
    await vi.waitFor(() =>
      expect(out.some((m) => m.type === "error" && m.runId === "a")).toBe(true),
    );
    const error = out.find((m) => m.type === "error")! as Extract<FromWorker, { type: "error" }>;
    expect(error.error.message).toContain("not available in ctx scripts");
  });

  it("openEOConnect resolves as an empty result", () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({ type: "openEOConnect", runId: "a", token: "tok" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: "result",
      runId: "a",
      item: { properties: { processed_by: "openeo" } },
    });
  });

  it("accepts a run after the previous one terminated", async () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    bus.handle({ type: "run", runId: "a", code: "1" });
    await vi.waitFor(() =>
      expect(out.some((m) => m.type === "result" && m.runId === "a")).toBe(true),
    );
    bus.handle({ type: "run", runId: "b", code: "2" });
    await vi.waitFor(() =>
      expect(out.some((m) => m.type === "result" && m.runId === "b")).toBe(true),
    );
  });
});
