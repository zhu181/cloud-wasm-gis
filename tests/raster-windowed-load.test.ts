// ctx.raster.load({ window, level }) (#75): a windowed load fetches the whole
// asset (the same cost as a plain load, so the budget check is honest),
// decodes the requested window, and re-encodes it as a f64 COG a script can
// hand straight to ctx.map.addLayer. Plus the readBand normalization: a
// pixel equal to the file's nodata comes back as NaN.

import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { LogApi, StacItem } from "../src/editor/ctx.d.ts";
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

/** A north-up 4x3 raster in EPSG:4326 — a geographic CRS keeps the WGS84
 *  window arithmetic exact, so the sub-window asserts land on real pixels. */
const geographic = {
  values: Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  width: 4,
  height: 3,
  epsg: 4326,
  transform: Float64Array.from([10, 0.1, 0, 50, 0, -0.1]),
  nodata: -9999,
};

const ITEM: StacItem = {
  type: "Feature",
  id: "test-item",
  collection: "test",
  bbox: [10, 49.7, 10.4, 50],
  geometry: null,
  properties: { datetime: new Date().toISOString(), processed_by: "stac" },
  assets: { visual: { href: "https://example.org/dem.tif" } },
};

beforeAll(async () => {
  const dir = new URL("../public/vendor/geolibre-wasm-1.9.0/", import.meta.url);
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const vendored = /vendor\/geolibre-wasm-[^/]+\/(.+)$/.exec(url);
    if (vendored?.[1]) {
      return new Response(new Uint8Array(await readFile(new URL(vendored[1], dir))));
    }
    if (url.startsWith("https://example.org/")) {
      const bytes = await createRasterApi(runtime()).writeCOG(geographic);
      return new Response(new Uint8Array(bytes));
    }
    return real(input);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Decode bytes with the same reader the worker uses. */
async function decode(bytes: ArrayBuffer) {
  const lib = await import("geolibre-wasm");
  return new lib.GeoTiffReader(new Uint8Array(bytes));
}

describe("ctx.raster.load({ window, level })", () => {
  it("re-encodes the requested sub-window as a COG with its own georeferencing", async () => {
    const api = createRasterApi(runtime());
    // Cols 1..3, rows 0..1 of the fixture → values [2, 3, 4, 6, 7, 8]. The
    // bbox sits mid-pixel: floor/ceil is deliberately conservative, and a
    // bbox exactly on a pixel edge rounds outward (10.1 lands on col 0).
    // (the window/level options land with the ctx.d.ts update below)
    const cog = await api.load(ITEM, {
      asset: "visual",
      window: [10.15, 49.85, 10.35, 50],
    } as Parameters<typeof api.load>[1]);
    expect(cog.data).toBeInstanceOf(ArrayBuffer);
    expect(cog.bytes).toBe(cog.data.byteLength);
    expect(cog.item?.id).toBe("test-item");

    const reader = await decode(cog.data);
    try {
      expect(reader.width).toBe(3);
      expect(reader.height).toBe(2);
      expect(reader.epsg).toBe(4326);
      const band = reader.read_band_f64(0);
      expect(Array.from(band).map((v) => Math.round(v))).toEqual([2, 3, 4, 6, 7, 8]);
      // The window's own geotransform starts at its west/north corner.
      const t = reader.geo_transform();
      expect(t[0]).toBeCloseTo(10.1, 6);
      expect(t[3]).toBeCloseTo(50, 6);
    } finally {
      reader.free();
    }
  });

  it("a level without a window reads that whole overview", async () => {
    const api = createRasterApi(runtime());
    const cog = await api.load(ITEM, { asset: "visual", level: 0 } as Parameters<
      typeof api.load
    >[1]);
    const reader = await decode(cog.data);
    try {
      expect(reader.width).toBe(4);
      expect(reader.height).toBe(3);
      expect(Array.from(reader.read_band_f64(0)).map((v) => Math.round(v))).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
    } finally {
      reader.free();
    }
  });

  it("stays a plain whole-file load without window or level", async () => {
    const api = createRasterApi(runtime());
    const cog = await api.load(ITEM, { asset: "visual" });
    const reader = await decode(cog.data);
    try {
      // The original bytes, not a re-encode: same dimensions, f64 samples.
      expect(reader.width).toBe(4);
      expect(reader.height).toBe(3);
    } finally {
      reader.free();
    }
  });
});

describe("readBand nodata normalization (#75)", () => {
  it("returns NaN where the file says nodata, and reports the sentinel on the handle", async () => {
    const api = createRasterApi(runtime());
    const values = Float64Array.from([1, -9999, 3, -9999, 5, 6]);
    const handle = await api.open(
      await api.writeCOG({ ...geographic, values, width: 3, height: 2 }),
    );
    try {
      expect(handle.nodata).toBe(-9999);
      const band = api.readBand(handle, 0);
      expect(band[0]).toBe(1);
      expect(Number.isNaN(band[1])).toBe(true);
      expect(Number.isNaN(band[3])).toBe(true);
      expect(band[4]).toBe(5);
      // stats sees the same normalization: only 4 valid pixels remain.
      expect(api.stats(handle)).toEqual({ min: 1, max: 6, mean: (1 + 3 + 5 + 6) / 4, valid: 4 });
    } finally {
      handle.dispose();
    }
  });
});
