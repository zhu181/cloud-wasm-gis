// ctx.raster.writeCOG (#37): the write half of the raster path. A script could
// read a window (ctx.raster.window) but had no way to turn pixels it computed
// into bytes for ctx.map.addLayer or export — docs/ctx-api.md §3 pinned
// `writeCOG` while nothing implemented it. These tests pin the encode against
// the same wasm lib the worker loads: write, read the bytes back with the
// whole-file reader, and decode them through the API's own window() path.

import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { LogApi } from "../src/editor/ctx.d.ts";
import { CtxError } from "../src/worker/runner/errors.ts";
import { createRasterApi, type RasterRuntime } from "../src/worker/runner/raster.ts";

const log: LogApi = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  progress: () => {},
};

const runtime = (overrides: Partial<RasterRuntime> = {}): RasterRuntime => ({
  checkCancel: () => {},
  signal: new AbortController().signal,
  log,
  memoryBudget: 64 * 1024 * 1024,
  ...overrides,
});

/** A north-up 4x3 window in UTM 33N, as ctx.raster.window() would hand one back. */
const window = {
  values: Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  width: 4,
  height: 3,
  epsg: 32633,
  transform: Float64Array.from([500000, 10, 0, 4000000, 0, -10]),
  nodata: -9999,
};

/** The vendored lib wasm, so ensureLib() loads without HTTP (see raster-plain-geotiff.test.ts). */
beforeAll(async () => {
  const dir = new URL("../public/vendor/geolibre-wasm-1.9.0/", import.meta.url);
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    // fetchWasm calls fetch with a BASE_URL-relative string; only that form
    // carries the vendored wasm here, everything else goes to the real fetch.
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const vendored = /vendor\/geolibre-wasm-[^/]+\/(.+)$/.exec(url);
    if (vendored?.[1]) {
      return new Response(new Uint8Array(await readFile(new URL(vendored[1], dir))));
    }
    return real(input);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Decode bytes with the same reader the worker uses (the module is initialized by writeCOG). */
async function decode(bytes: ArrayBuffer) {
  const lib = await import("geolibre-wasm");
  return new lib.GeoTiffReader(new Uint8Array(bytes));
}

describe("ctx.raster.writeCOG", () => {
  it("encodes a window as a COG the reader decodes unchanged", async () => {
    const api = createRasterApi(runtime());
    const bytes = await api.writeCOG(window);
    expect(bytes).toBeInstanceOf(ArrayBuffer);

    const reader = await decode(bytes);
    try {
      expect(reader.width).toBe(4);
      expect(reader.height).toBe(3);
      expect(reader.bands).toBe(1);
      expect(reader.epsg).toBe(32633);
      expect(reader.nodata).toBe(-9999);
      expect(Array.from(reader.read_band_f64(0))).toEqual(Array.from(window.values));
      expect(Array.from(reader.geo_transform())).toEqual(Array.from(window.transform));
      const info = JSON.parse(reader.info_json()) as { compression: string };
      expect(info.compression).toBe("Deflate");
    } finally {
      reader.free();
    }
  });

  it("produces bytes its own window() path reads back — the #37 round trip", async () => {
    const api = createRasterApi(runtime());
    const bytes = await api.writeCOG(window);

    const readBack = await api.window(bytes, {});
    expect(readBack.width).toBe(window.width);
    expect(readBack.height).toBe(window.height);
    expect(Array.from(readBack.values)).toEqual(Array.from(window.values));
    expect(Array.from(readBack.transform)).toEqual(Array.from(window.transform));
    expect(readBack.epsg).toBe(window.epsg);
    expect(readBack.nodata).toBe(window.nodata);
  });

  it("keeps bands pixel-interleaved so a multiband window survives", async () => {
    const api = createRasterApi(runtime());
    // 2x2, two bands: pixel0 = (1, 10), pixel1 = (2, 20), …
    const interleaved = Float64Array.from([1, 10, 2, 20, 3, 30, 4, 40]);
    const bytes = await api.writeCOG({
      ...window,
      values: interleaved,
      width: 2,
      height: 2,
      bands: 2,
    });

    const reader = await decode(bytes);
    try {
      expect(reader.bands).toBe(2);
      expect(Array.from(reader.read_all_f64())).toEqual(Array.from(interleaved));
      expect(Array.from(reader.read_band_f64(0))).toEqual([1, 2, 3, 4]);
      expect(Array.from(reader.read_band_f64(1))).toEqual([10, 20, 30, 40]);
    } finally {
      reader.free();
    }
  });

  it("writes u8/u16 samples — the formats the GPU path can draw", async () => {
    const api = createRasterApi(runtime());
    const u8 = Float64Array.from({ length: 12 }, (_, i) => i * 20);
    const bytes8 = await api.writeCOG({ ...window, values: u8, dtype: "u8", nodata: 240 });
    const reader8 = await decode(bytes8);
    try {
      expect(Array.from(reader8.read_band_u8(0))).toEqual(Array.from(u8));
      expect(reader8.nodata).toBe(240);
    } finally {
      reader8.free();
    }

    const u16 = Float64Array.from({ length: 12 }, (_, i) => i * 5000);
    const bytes16 = await api.writeCOG({ ...window, values: u16, dtype: "u16", nodata: 65535 });
    const reader16 = await decode(bytes16);
    try {
      expect(Array.from(reader16.read_band_u16(0))).toEqual(Array.from(u16));
    } finally {
      reader16.free();
    }
  });

  it("honours the requested compression", async () => {
    const api = createRasterApi(runtime());
    const names = { deflate: "Deflate", lzw: "Lzw", none: "None" } as const;
    for (const [compression, infoName] of Object.entries(names)) {
      const bytes = await api.writeCOG({
        ...window,
        compression: compression as keyof typeof names,
      });
      const reader = await decode(bytes);
      try {
        const info = JSON.parse(reader.info_json()) as { compression: string };
        expect(info.compression, compression).toBe(infoName);
        expect(Array.from(reader.read_band_f64(0)), compression).toEqual(Array.from(window.values));
      } finally {
        reader.free();
      }
    }
  });

  it("rejects inputs it cannot encode instead of writing a wrong raster", async () => {
    const api = createRasterApi(runtime());
    const cases: [string, Record<string, unknown>, string][] = [
      ["a zero width", { ...window, width: 0 }, "width"],
      ["a short values array", { ...window, values: new Float64Array(5) }, "do not fill"],
      ["a 3-value transform", { ...window, transform: new Float64Array(3) }, "transform"],
      ["an out-of-range epsg", { ...window, epsg: 0 }, "epsg"],
      ["an unknown compression", { ...window, compression: "zip" }, "compression"],
      [
        "a rotated transform",
        { ...window, transform: Float64Array.from([500000, 10, 0.5, 4000000, 0.25, -10]) },
        "rotated",
      ],
      ["a NaN nodata", { ...window, nodata: Number.NaN }, "nodata"],
      ["an unsupported dtype", { ...window, dtype: "i32" }, "dtype"],
      [
        "a u8 window with a fractional value",
        {
          ...window,
          dtype: "u8",
          values: Float64Array.from([0, 1.5, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
        },
        "whole numbers",
      ],
      [
        "a u8 window over 255",
        {
          ...window,
          dtype: "u8",
          values: Float64Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 300]),
        },
        "outside that range",
      ],
      [
        "a u8 nodata it cannot store",
        { ...window, dtype: "u8", nodata: -9999 },
        "cannot store nodata",
      ],
    ];
    for (const [label, q, needle] of cases) {
      const error = await api.writeCOG(q as never).catch((e: unknown) => e);
      expect(error, label).toBeInstanceOf(CtxError);
      expect((error as CtxError).code, label).toBe("INVALID_INPUT");
      expect((error as CtxError).message, label).toContain(needle);
    }
  });

  it("refuses a window over the memory budget", async () => {
    const api = createRasterApi(runtime({ memoryBudget: 64 }));
    const error = await api.writeCOG(window).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CtxError);
    expect((error as CtxError).code).toBe("QUOTA");
  });

  it("checks for cancellation before encoding", async () => {
    const canceled = new CtxError("canceled", { code: "CANCELED" });
    const api = createRasterApi(
      runtime({
        checkCancel: () => {
          throw canceled;
        },
      }),
    );
    expect(await api.writeCOG(window).catch((e: unknown) => e)).toBe(canceled);
  });
});
