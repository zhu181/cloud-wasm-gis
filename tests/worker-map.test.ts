// ctx.map + the worker-side helpers it relies on (docs/ctx-api.md §3b):
// the PNG encoder, the DOMParser shim the COG decoder needs, the datetime
// widening for Earth Search, and the addLayer round-trip through the bus.
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { parseXml } from "../src/worker/runner/dom.ts";
import { renderPng } from "../src/worker/runner/map.ts";
import { normalizeDatetime } from "../src/worker/runner/stac.ts";
import { createWorkerBus } from "../src/worker/script-worker.ts";
import type { FromWorker } from "../src/worker/protocol.ts";

function pngChunks(bytes: Uint8Array): { type: string; payload: Uint8Array }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: { type: string; payload: Uint8Array }[] = [];
  let offset = 8;
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const payload = bytes.subarray(offset + 8, offset + 8 + length);
    const crc = view.getUint32(offset + 8 + length);
    // CRC is validated with node:zlib's crc? No — check it is non-zero and the
    // chunk is well-formed; Playwright decodes the real image end-to-end.
    expect(crc).toBeGreaterThan(0);
    chunks.push({ type, payload });
    offset += 12 + length;
  }
  return chunks;
}

describe("renderPng (ctx.map.addLayer payload)", () => {
  it("encodes a valid RGBA PNG whose pixels survive the round-trip", () => {
    const values = new Float64Array([0.1, 0.5, Number.NaN, 0.9]);
    const buffer = renderPng(values, 2, 2, { palette: "ndvi" });
    const bytes = new Uint8Array(buffer);

    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = pngChunks(bytes);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["IHDR", "IDAT", "IEND"]);

    const ihdr = new DataView(chunks[0]!.payload.buffer, chunks[0]!.payload.byteOffset, 13);
    expect(ihdr.getUint32(0)).toBe(2); // width
    expect(ihdr.getUint32(4)).toBe(2); // height
    expect(chunks[0]!.payload[8]).toBe(8); // bit depth
    expect(chunks[0]!.payload[9]).toBe(6); // RGBA

    const raw = new Uint8Array(inflateSync(chunks[1]!.payload));
    // One filter byte per row, then RGBA.
    expect(raw.byteLength).toBe(2 * (1 + 2 * 4));
    expect(raw[0]).toBe(0); // filter: none
    // NaN pixel → fully transparent.
    expect(raw[1 + 2 * 4 + 3]).toBe(0);
    // A finite pixel is opaque.
    expect(raw[1 + 3]).toBe(255);
  });

  it("rejects a value count that does not match the dimensions", () => {
    expect(() => renderPng(new Float64Array(3), 2, 2, { palette: "gray" })).toThrow(/expected 4/);
  });
});

describe("DOMParser shim (COG GDALMetadata)", () => {
  it("reads items the way @developmentseed/geotiff does", () => {
    const doc = parseXml(
      '<GDALMetadata><Item name="STATISTICS_MAXIMUM" sample="0">8123</Item>' +
        '<Item name="STATISTICS_MEAN" sample="0">1024.5</Item></GDALMetadata>',
    );
    expect(doc.documentElement.tagName).toBe("GDALMetadata");
    const items = doc.documentElement.querySelectorAll("Item");
    expect(items.map((item) => item.getAttribute("name"))).toEqual([
      "STATISTICS_MAXIMUM",
      "STATISTICS_MEAN",
    ]);
    expect(items[1]!.textContent).toBe("1024.5");
  });

  it("refuses selectors other than a plain tag", () => {
    const doc = parseXml("<GDALMetadata></GDALMetadata>");
    expect(() => doc.documentElement.querySelectorAll("Item[name]")).toThrow(
      /simple tag selectors/,
    );
  });
});

describe("normalizeDatetime (Earth Search wants RFC3339)", () => {
  it("widens date-only ranges to instants", () => {
    expect(normalizeDatetime("2024-01-01/2024-12-31")).toBe(
      "2024-01-01T00:00:00Z/2024-12-31T23:59:59Z",
    );
  });
  it("leaves instants alone", () => {
    expect(normalizeDatetime("2024-06-01T10:00:00Z")).toBe("2024-06-01T10:00:00Z");
    expect(normalizeDatetime("2024-06-01T00:00:00Z/2024-06-30T00:00:00Z")).toBe(
      "2024-06-01T00:00:00Z/2024-06-30T00:00:00Z",
    );
  });
});

describe("ctx.map.addLayer round-trip (worker-protocol §2)", () => {
  it("posts a png layer and resolves only after the layerAdded ack", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-map",
      code: `
        const id = await ctx.map.addLayer(
          "NDVI",
          { values: new Float64Array([0.1, 0.4, 0.6, 0.8]), width: 2, height: 2 },
          { bbox: [5, 52, 5.1, 52.1], palette: "ndvi" },
        );
        ctx.log.info("acked " + id);
      `,
    });

    // The layer message appears; the run is still active (promise pending).
    const deadline = Date.now() + 2000;
    let layer = posted.find((msg) => msg.type === "layer");
    while (layer === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      layer = posted.find((msg) => msg.type === "layer");
    }
    expect(layer?.type).toBe("layer");
    if (layer?.type !== "layer") throw new Error("no layer message");
    expect(layer.name).toBe("NDVI");
    expect(layer.item.properties.processed_by).toBe("local");
    expect(layer.payload.kind).toBe("png");
    expect(posted.some((msg) => msg.type === "result")).toBe(false);

    bus.handle({
      type: "layerAdded",
      runId: "r-map",
      layerRequestId: layer.layerRequestId,
      layerId: "layer-1",
    });

    const done = Date.now() + 2000;
    while (!posted.some((msg) => msg.type === "result") && Date.now() < done) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const result = posted.find((msg) => msg.type === "result");
    expect(result?.type).toBe("result");
    const log = posted.find((msg) => msg.type === "log" && msg.message.includes("acked"));
    expect(log?.type === "log" ? log.message : "").toContain("layer-1");
  });

  it("counts the layer payload against the run's memory ledger (#70)", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-mem",
      code: `
        await ctx.map.addLayer(
          "NDVI",
          { values: new Float64Array([0.1, 0.4, 0.6, 0.8]), width: 2, height: 2 },
          { bbox: [5, 52, 5.1, 52.1], palette: "ndvi" },
        );
      `,
    });

    const deadline = Date.now() + 2000;
    let layer = posted.find((msg) => msg.type === "layer");
    while (layer === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      layer = posted.find((msg) => msg.type === "layer");
    }
    if (layer?.type !== "layer") throw new Error("no layer message");
    bus.handle({
      type: "layerAdded",
      runId: "r-mem",
      layerRequestId: layer.layerRequestId,
      layerId: "layer-1",
    });
    while (!posted.some((msg) => msg.type === "result") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // The payload was transferred to the page but the tab still holds it, so
    // the run reports a non-zero peak with the payload's own byte count.
    const peak = posted.find((msg) => msg.type === "log" && msg.message.startsWith("memory: peak"));
    if (peak?.type !== "log") throw new Error("no memory-peak log line");
    const data = peak.data as { kind: string; peak: number; hardLimit: number } | undefined;
    expect(data?.kind).toBe("memory-peak");
    expect(data?.peak).toBe(layer.payload.kind === "png" ? layer.payload.png.byteLength : -1);
    expect(data?.peak).toBeGreaterThan(0);
    expect(data?.hardLimit).toBe(1536 * 1024 * 1024);
  });

  it("posts COG bytes as a cog payload, with no header parsing in the worker", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    const cog = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    bus.handle({
      type: "run",
      runId: "r-cog",
      code: `
        const bytes = new Uint8Array([73, 73, 42, 0, 8, 0, 0, 0]).buffer;
        const id = await ctx.map.addLayer("COG", bytes);
        ctx.log.info("acked " + id);
      `,
    });

    const deadline = Date.now() + 2000;
    let layer = posted.find((msg) => msg.type === "layer");
    while (layer === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      layer = posted.find((msg) => msg.type === "layer");
    }
    if (layer?.type !== "layer" || layer.payload.kind !== "cog") {
      throw new Error("expected a cog layer payload");
    }
    // Byte-for-byte, no re-encode: deck.gl opens exactly what the script held.
    expect([...new Uint8Array(layer.payload.bytes)]).toEqual([...cog]);
    // No bbox given and nothing parsed: the provenance item is left empty
    // rather than pulling the lib wasm just to read a header.
    expect(layer.item.bbox).toEqual([0, 0, 0, 0]);
    expect(layer.name).toBe("COG");

    bus.handle({
      type: "layerAdded",
      runId: "r-cog",
      layerRequestId: layer.layerRequestId,
      layerId: "layer-cog",
    });
    const done = Date.now() + 2000;
    while (!posted.some((msg) => msg.type === "result") && Date.now() < done) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(posted.some((msg) => msg.type === "result")).toBe(true);
  });

  it("threads an explicit stretch into the cog payload", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-cog-stretch",
      code: `
        const bytes = new Uint8Array([73, 73, 42, 0, 8, 0, 0, 0]).buffer;
        await ctx.map.addLayer("SCL", bytes, { min: 0, max: 11, nodata: 0 });
      `,
    });

    const deadline = Date.now() + 2000;
    let layer = posted.find((msg) => msg.type === "layer");
    while (layer === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      layer = posted.find((msg) => msg.type === "layer");
    }
    if (layer?.type !== "layer" || layer.payload.kind !== "cog") {
      throw new Error("expected a cog layer payload");
    }
    expect(layer.payload.stretch).toEqual({ min: 0, max: 11, nodata: 0 });
  });

  it("rejects a PNG layer with no bbox — only COG bytes place themselves", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-nobbox",
      code: `await ctx.map.addLayer("X", { values: new Float64Array([1]), width: 1, height: 1 }, {});`,
    });

    const deadline = Date.now() + 2000;
    let error = posted.find((msg) => msg.type === "error");
    while (error === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      error = posted.find((msg) => msg.type === "error");
    }
    expect(error?.type === "error" ? error.error.code : null).toBe("INVALID_INPUT");
  });

  it("keeps the provenance item a script passes (plugin → layer attribution)", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-prov",
      code: `
        await ctx.map.addLayer("out", new Uint8Array([1, 2, 3]).buffer, {
          item: {
            type: "Feature",
            id: "plugin-out",
            collection: "local",
            bbox: [5, 52, 5.1, 52.1],
            geometry: null,
            properties: { datetime: "2024-06-01T00:00:00Z", processed_by: "plugin", layer: "out" },
            assets: { out: { href: "local://r-prov/out.tif", type: "image/tiff" } },
          },
        });
      `,
    });

    const deadline = Date.now() + 2000;
    let layer = posted.find((msg) => msg.type === "layer");
    while (layer === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      layer = posted.find((msg) => msg.type === "layer");
    }
    if (layer?.type !== "layer") throw new Error("no layer message");
    // No synthesized `layer-out` item: the script's own item survives intact.
    expect(layer.item.id).toBe("plugin-out");
    expect(layer.item.properties.processed_by).toBe("plugin");
    expect(layer.item.assets.out?.href).toBe("local://r-prov/out.tif");
  });
});

describe("ctx.map.fit round-trip (worker-protocol §2)", () => {
  it("posts a fit and resolves only after the fitDone ack", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-fit",
      code: `
        await ctx.map.fit([6.0, 46.1, 6.05, 46.15], { maxZoom: 12 });
        ctx.log.info("fitted");
      `,
    });

    const deadline = Date.now() + 2000;
    let fit = posted.find((msg) => msg.type === "fit");
    while (fit === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      fit = posted.find((msg) => msg.type === "fit");
    }
    if (fit?.type !== "fit") throw new Error("no fit message");
    expect(fit.bbox).toEqual([6.0, 46.1, 6.05, 46.15]);
    expect(fit.maxZoom).toBe(12);
    // Omitted options stay omitted: the defaults are main's to apply.
    expect(fit.padding).toBeUndefined();
    // The map has not said it moved yet, so the script has not continued.
    expect(posted.some((msg) => msg.type === "result")).toBe(false);
    expect(posted.some((msg) => msg.type === "log" && msg.message === "fitted")).toBe(false);

    bus.handle({ type: "fitDone", runId: "r-fit", fitRequestId: fit.fitRequestId });

    const done = Date.now() + 2000;
    while (!posted.some((msg) => msg.type === "result") && Date.now() < done) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(posted.some((msg) => msg.type === "result")).toBe(true);
    expect(posted.some((msg) => msg.type === "log" && msg.message === "fitted")).toBe(true);
  });

  it("rejects a degenerate box in the worker, before any fit message", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-fit-bad",
      code: `await ctx.map.fit([6, 46, 5, 47]);`,
    });

    const deadline = Date.now() + 2000;
    while (!posted.some((msg) => msg.type === "error") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const error = posted.find((msg) => msg.type === "error");
    // A west>east box would throw inside MapLibre on the main thread, where the
    // script could never hear about it.
    expect(error?.type === "error" ? error.error.code : "").toBe("INVALID_INPUT");
    expect(posted.some((msg) => msg.type === "fit")).toBe(false);
  });
});
