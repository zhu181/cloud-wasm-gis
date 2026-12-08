// Real-network integration for the star chain's data legs:
// Earth Search v1 stac.search → windowed COG reads (red + nir) → local NDVI
// math verified on the returned windows. Skipped unless RUN_NETWORK_TESTS=1.
//
// Environment: plain node (its fetch honours Range headers; happy-dom's
// fetch does not) plus a DOMParser shim — @developmentseed/geotiff's GDAL
// sidecar parse needs DOMParser, which the worker global always has.
import { Window } from "happy-dom";
const domWindow = new Window();
const g = globalThis as { DOMParser?: unknown; XMLSerializer?: unknown };
g.DOMParser ??= domWindow.DOMParser;
g.XMLSerializer ??= domWindow.XMLSerializer;
import { describe, expect, it } from "vite-plus/test";
import type { LogApi } from "../src/editor/ctx.d.ts";
import type { BBox } from "../src/worker/protocol.ts";
import { createRasterApi, computeNdvi } from "../src/worker/runner/raster.ts";
import { createStacApi } from "../src/worker/runner/stac.ts";

const run = process.env.RUN_NETWORK_TESTS === "1";
const d = run ? describe : describe.skip;

const BBOX: BBox = [-15.62, 27.78, -15.56, 27.84]; // small window on the spike's Gran Canaria tile

function silentLog(): LogApi {
  return { debug() {}, info() {}, warn() {}, error() {}, progress() {} };
}

d("earth-search → raster.window → NDVI", () => {
  it("searches sentinel-2-l2a and reads two aligned windows", async () => {
    const signal = new AbortController().signal;
    const checkCancel = (): void => {};
    const stac = createStacApi({ checkCancel, log: silentLog(), signal });
    const found = await stac.search({
      bbox: BBOX,
      collections: ["sentinel-2-l2a"],
      datetime: "2024-06-01T00:00:00Z/2024-09-01T00:00:00Z", // Earth Search wants full RFC3339
      limit: 5,
      query: { "eo:cloud_cover": { lt: 30 } },
    });
    expect(found.items.length).toBeGreaterThan(0);
    expect(found.matched).toBeGreaterThanOrEqual(found.items.length);
    const item = found.items[0]!;
    expect(item.properties.processed_by).toBe("stac");
    expect(item.properties.datetime).not.toBe("");

    const raster = createRasterApi({
      checkCancel,
      signal,
      log: silentLog(),
      memoryBudget: 512 * 1024 * 1024,
    });
    const red = await raster.window(item, { asset: "red", bbox: BBOX, size: 128 });
    const nir = await raster.window(item, { asset: "nir", bbox: BBOX, size: 128 });

    expect(red.width).toBe(nir.width);
    expect(red.height).toBe(nir.height);
    expect(red.values).toBeInstanceOf(Float64Array);
    expect(red.values.length).toBe(red.width * red.height);
    expect(red.transform.length).toBe(6);
    expect(red.epsg).toBeGreaterThanOrEqual(32600); // UTM zone 28 north → EPSG:326xx

    const ndvi = computeNdvi(red.values, nir.values);
    let valid = 0;
    for (let i = 0; i < ndvi.length; i++) {
      if (!Number.isFinite(ndvi[i]!)) continue;
      valid++;
      expect(Math.abs(ndvi[i]!), `ndvi[${i}] in range`).toBeLessThanOrEqual(1);
      if (i % 997 === 0) {
        const denom = nir.values[i]! + red.values[i]!;
        expect(ndvi[i]).toBeCloseTo((nir.values[i]! - red.values[i]!) / denom, 6);
      }
    }
    expect(valid).toBeGreaterThan(ndvi.length * 0.5);
  }, 180_000);
});
