// ctx.raster.open/readBand/stats (#37): the handle half of the raster path.
// docs/ctx-api.md §3 pinned all three while nothing implemented them; a script
// could read a window but never inspect bands or run statistics over a decoded
// COG. These tests pin the handle lifecycle: fields from the file, band reads
// that survive dispose, stats that skip nodata/NaN, and the run-end release
// that keeps a long-lived worker from leaking wasm memory across runs.

import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { LogApi, RasterHandle } from "../src/editor/ctx.d.ts";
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

beforeAll(async () => {
  const dir = new URL("../public/vendor/geolibre-wasm-1.9.0/", import.meta.url);
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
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

/** Encode the fixture (or a variant) so open() has real COG bytes to parse. */
async function cog(
  overrides: Partial<Parameters<ReturnType<typeof createRasterApi>["writeCOG"]>[0]> = {},
) {
  return createRasterApi(runtime()).writeCOG({ ...window, ...overrides });
}

describe("ctx.raster.open", () => {
  it("returns a handle describing the file the bytes carry", async () => {
    const api = createRasterApi(runtime());
    const handle = await api.open(await cog());
    try {
      expect(handle.width).toBe(4);
      expect(handle.height).toBe(3);
      expect(handle.bands).toBe(1);
      expect(handle.epsg).toBe(32633);
      expect(handle.nodata).toBe(-9999);
      expect(Array.from(handle.transform)).toEqual(Array.from(window.transform));
    } finally {
      handle.dispose();
    }
  });

  it("accepts CogBytes as well as raw bytes", async () => {
    const api = createRasterApi(runtime());
    const bytes = await cog();
    const handle = await api.open({ data: bytes, item: null, bytes: bytes.byteLength });
    try {
      expect(handle.width).toBe(4);
      expect(Array.from(api.readBand(handle, 0))).toEqual(Array.from(window.values));
    } finally {
      handle.dispose();
    }
  });

  it("rejects bytes it cannot parse instead of handing back an empty handle", async () => {
    const api = createRasterApi(runtime());
    const error = await api.open(new Uint8Array([1, 2, 3, 4]).buffer).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CtxError);
    expect((error as CtxError).code).toBe("DECODE");
  });

  it("refuses anything that is not bytes", async () => {
    const api = createRasterApi(runtime());
    const notBytes: [string, unknown][] = [
      ["a string", "bytes"],
      ["null", null],
      ["undefined", undefined],
      ["an object without bytes", { data: "nope" }],
    ];
    for (const [what, bad] of notBytes) {
      const error = await api.open(bad as never).catch((e: unknown) => e);
      expect(error, what).toBeInstanceOf(CtxError);
      expect((error as CtxError).code).toBe("INVALID_INPUT");
    }
  });

  it("counts live handles against the memory budget", async () => {
    const api = createRasterApi(runtime({ memoryBudget: 100 })); // one 4x3 f64 handle = 96 bytes
    const bytes = await cog();
    const first = await api.open(bytes);
    try {
      const error = await api.open(bytes).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CtxError);
      expect((error as CtxError).code).toBe("QUOTA");
      expect((error as CtxError).message).toContain("already open");
    } finally {
      first.dispose();
    }
    // The disposed handle returned its bytes: the budget is usable again.
    const again = await api.open(bytes);
    again.dispose();
  });

  it("checks for cancellation before loading the wasm module", async () => {
    const canceled = new CtxError("canceled", { code: "CANCELED" });
    const api = createRasterApi(
      runtime({
        checkCancel: () => {
          throw canceled;
        },
      }),
    );
    expect(await api.open(new ArrayBuffer(8)).catch((e: unknown) => e)).toBe(canceled);
  });
});

describe("ctx.raster.readBand", () => {
  it("returns row-major values, band 0 by default in stats", async () => {
    const api = createRasterApi(runtime());
    const handle = await api.open(await cog());
    try {
      expect(Array.from(api.readBand(handle, 0))).toEqual(Array.from(window.values));
      expect(api.readBand(handle, 0)).toBeInstanceOf(Float64Array);
      expect(api.stats(handle)).toEqual({ min: 1, max: 12, mean: 6.5, valid: 12 });
    } finally {
      handle.dispose();
    }
  });

  it("reads each band of a multiband COG separately", async () => {
    const api = createRasterApi(runtime());
    const interleaved = Float64Array.from([1, 10, 2, 20, 3, 30, 4, 40]);
    const handle = await api.open(
      await cog({ values: interleaved, width: 2, height: 2, bands: 2 }),
    );
    try {
      expect(handle.bands).toBe(2);
      expect(Array.from(api.readBand(handle, 0))).toEqual([1, 2, 3, 4]);
      expect(Array.from(api.readBand(handle, 1))).toEqual([10, 20, 30, 40]);
      expect(api.stats(handle, 1)).toEqual({ min: 10, max: 40, mean: 25, valid: 4 });
    } finally {
      handle.dispose();
    }
  });

  it("hands back a copy that survives the handle", async () => {
    const api = createRasterApi(runtime());
    const handle = await api.open(await cog());
    const band = api.readBand(handle, 0);
    handle.dispose();
    // Reading wasm memory after free() would throw; a copy does not.
    expect(Array.from(band)).toEqual(Array.from(window.values));
  });

  it("rejects a disposed handle, a foreign handle and an out-of-range band", async () => {
    const api = createRasterApi(runtime());
    const handle = await api.open(await cog());
    for (const bad of [-1, 1, 0.5, Number.NaN]) {
      const error = (() => {
        try {
          return api.readBand(handle, bad);
        } catch (e) {
          return e;
        }
      })();
      expect(error, String(bad)).toBeInstanceOf(CtxError);
      expect((error as CtxError).code).toBe("INVALID_INPUT");
      expect((error as CtxError).message).toContain("out of range");
    }
    const foreign = (() => {
      try {
        return api.readBand({} as RasterHandle, 0);
      } catch (e) {
        return e;
      }
    })();
    expect((foreign as CtxError).code).toBe("INVALID_INPUT");
    expect((foreign as CtxError).message).toContain("not a raster handle");

    handle.dispose();
    const disposed = (() => {
      try {
        return api.readBand(handle, 0);
      } catch (e) {
        return e;
      }
    })();
    expect((disposed as CtxError).code).toBe("INVALID_INPUT");
    expect((disposed as CtxError).message).toContain("disposed");
    handle.dispose(); // idempotent: a second dispose is a no-op, not a trap
  });
});

describe("ctx.raster.stats", () => {
  it("skips NaN and the raster's nodata value", async () => {
    const api = createRasterApi(runtime());
    const values = window.values.slice();
    values[0] = Number.NaN;
    values[3] = -9999;
    const handle = await api.open(await cog({ values }));
    try {
      // 10 valid pixels: NaN at 0 and -9999 at 3 are dropped, sum 73.
      const stats = api.stats(handle, 0);
      expect(stats.valid).toBe(10);
      expect(stats.min).toBe(2);
      expect(stats.max).toBe(12);
      expect(stats.mean).toBeCloseTo(7.3, 10);
    } finally {
      handle.dispose();
    }
  });

  it("refuses a band with no valid pixels", async () => {
    const api = createRasterApi(runtime());
    const handle = await api.open(await cog({ values: new Float64Array(12).fill(-9999) }));
    try {
      const error = (() => {
        try {
          return api.stats(handle);
        } catch (e) {
          return e;
        }
      })();
      expect(error).toBeInstanceOf(CtxError);
      expect((error as CtxError).code).toBe("INVALID_INPUT");
      expect((error as CtxError).message).toContain("no valid pixels");
    } finally {
      handle.dispose();
    }
  });
});

describe("run-end disposal", () => {
  it("releases handles the script left open, and the budget with them", async () => {
    const cleanups: (() => void)[] = [];
    const api = createRasterApi(
      runtime({ memoryBudget: 100, onCleanup: (release) => cleanups.push(release) }),
    );
    const bytes = await cog();
    const handle = await api.open(bytes);
    expect(cleanups).toHaveLength(1);

    for (const cleanup of cleanups) cleanup();
    const error = (() => {
      try {
        return api.readBand(handle, 0);
      } catch (e) {
        return e;
      }
    })();
    expect((error as CtxError).message).toContain("disposed");

    // liveBytes was zeroed too, so the next run's open() fits the same budget.
    const next = await api.open(bytes);
    next.dispose();
  });
});
