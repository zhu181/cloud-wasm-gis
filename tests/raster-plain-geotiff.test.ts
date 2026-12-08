// The openEO result path: `ctx.raster.load(item)` hands back a whole GTiff that
// is usually *not* a COG, and @cogeotiff refuses anything without tiles
// ("Tiff is not tiled"). windowFromBytes therefore falls back to geolibre's
// whole-file reader — this pins both halves of that decision against fixtures
// built here, with no network and no CDSE credits (docs/ctx-api.md §6b).

import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { LogApi } from "../src/editor/ctx.d.ts";
import { CtxError } from "../src/worker/runner/errors.ts";
import { createRasterApi, type RasterRuntime } from "../src/worker/runner/raster.ts";
import { buildPlainGeoTiff, PLAIN_TIFF } from "./helpers/plain-geotiff.ts";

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

/** The vendored lib wasm, so the fallback path loads without HTTP. */
beforeAll(async () => {
  const dir = new URL("../public/vendor/geolibre-wasm-1.9.0/", import.meta.url);
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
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

describe("a whole-file (non-COG) GTiff, as openEO returns it", () => {
  it("decodes a striped GTiff through the fallback and windows all of it", async () => {
    const api = createRasterApi(runtime());
    const window = await api.window(buildPlainGeoTiff(), {});

    expect(window.width).toBe(PLAIN_TIFF.width);
    expect(window.height).toBe(PLAIN_TIFF.height);
    expect(Array.from(window.values)).toEqual(PLAIN_TIFF.values.map((v) => expect.closeTo(v, 5)));
    expect(window.epsg).toBe(4326);
    expect(window.nodata).toBe(PLAIN_TIFF.nodata);
    // The geotransform survives, so the layer can be placed on the map.
    expect(Array.from(window.transform)).toEqual([10, 0.1, 0, 20.3, 0, -0.1]);
    window.bbox.forEach((value, i) => {
      expect(value).toBeCloseTo(PLAIN_TIFF.bbox[i]!, 6);
    });
  });

  it("windows a striped GTiff to a requested WGS84 bbox", async () => {
    const api = createRasterApi(runtime());
    // Columns 0..2 (x 10 -> 10.25 floored/ceiled) and rows 1..2 (y 20.15 -> 20.05).
    const window = await api.window(buildPlainGeoTiff(), {
      bbox: [10.05, 20.05, 10.25, 20.15],
      size: 2,
    });
    expect(window.width).toBe(3);
    expect(window.height).toBe(2);
    expect(Array.from(window.values)).toEqual(
      [5, 6, 7, 9, 10, 11].map((v) => expect.closeTo(v, 5)),
    );
  });

  it("still takes the tiled COG reader for a tiled (but non-COG) GTiff", async () => {
    const api = createRasterApi(runtime());
    const window = await api.window(buildPlainGeoTiff({ tiled: true }), {});
    expect(window.width).toBe(PLAIN_TIFF.width);
    expect(Array.from(window.values)).toEqual(PLAIN_TIFF.values.map((v) => expect.closeTo(v, 5)));
  });

  it("refuses to decode a whole image over the memory budget", async () => {
    const api = createRasterApi(runtime({ memoryBudget: 64 }));
    const error = await api.window(buildPlainGeoTiff(), {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CtxError);
    expect((error as CtxError).code).toBe("QUOTA");
  });
});
