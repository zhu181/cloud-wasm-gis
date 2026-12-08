// ctx.raster — the windowed COG read path (docs/ctx-api.md §3).
//
// Decode goes through the spike-proven @developmentseed/geotiff
// (research/cog-bytes-to-layer.md); geolibre-wasm integration is a later
// slice. Item-first flow: asset URL → header probe via HttpRangeSource
// (256 KiB doubling, 8 MiB cap, 206 asserted) → window computed from the
// bbox (WGS84, reprojected to the raster CRS) → per-tile reads →
// band-separate Float64 values, all cancel-aware and budget-checked.

import { transformBounds } from "@developmentseed/proj";
import { GeoTIFF } from "@developmentseed/geotiff";
import type { RasterArray } from "@developmentseed/geotiff";
import type { LogApi, RasterApi, RasterWindow } from "../../editor/ctx.d.ts";
import type { BBox, CogBytes, StacItem } from "../protocol.ts";
import {
  CtxError,
  invalidInput,
  networkError,
  notFound,
  quotaError,
  toCtxError,
} from "./errors.ts";

/** Human-safe rendering of a COG's crs field (EPSG number | PROJJSON | WKT). */
function describeCrs(crs: unknown): string {
  if (typeof crs === "number" || typeof crs === "string") return String(crs);
  try {
    return JSON.stringify(crs) ?? "unknown";
  } catch {
    return "unknown";
  }
}
import { bboxToCrsEnvelope, loadCrs } from "./proj.ts";
import { HttpRangeSource } from "./range-source.ts";
import { defaultRasterAsset, resolveAssetHref, validateBBox } from "./stac.ts";

export interface RasterRuntime {
  checkCancel(): void;
  signal: AbortSignal;
  log: LogApi;
  memoryBudget: number;
}

export interface WindowQuery {
  asset?: string;
  bbox?: BBox;
  level?: number;
  size?: number;
}

/** Longest-edge target when neither size nor level is given — keeps a
 *  default (no-query) window inside the memory budget instead of reading a
 *  full-resolution 10980² tile at ~1 GiB. */
const DEFAULT_WINDOW_SIZE = 1024;

interface RasterLevel {
  width: number;
  height: number;
  transform: readonly number[]; // [a, b, c, d, e, f]
  read(
    window: { colOff: number; rowOff: number; width: number; height: number },
    signal: AbortSignal,
  ): Promise<RasterArray>;
}

/** Full-resolution first, then overviews finest→coarsest (library order). */
function levelsFor(tiff: GeoTIFF): RasterLevel[] {
  return [
    {
      width: tiff.width,
      height: tiff.height,
      transform: tiff.transform,
      read: (win, signal) => tiff.read({ window: win, signal }),
    },
    ...tiff.overviews.map((ov) => ({
      width: ov.width,
      height: ov.height,
      transform: ov.transform,
      read: (
        win: { colOff: number; rowOff: number; width: number; height: number },
        signal: AbortSignal,
      ) => ov.read({ window: win, signal }),
    })),
  ];
}

/** Coarsest level whose longest edge still covers the size target (effective
 *  resolution stays >= the ask); a pinned q.level always wins. */
function pickLevelIndex(levels: RasterLevel[], q: WindowQuery): number {
  if (q.level !== undefined) {
    if (!Number.isInteger(q.level) || q.level < 0 || q.level >= levels.length) {
      throw invalidInput(
        `level ${q.level} out of range (${levels.length - 1} overview levels available)`,
      );
    }
    return q.level;
  }
  const target = q.size ?? DEFAULT_WINDOW_SIZE;
  for (let i = levels.length - 1; i > 0; i--) {
    if (Math.max(levels[i]!.width, levels[i]!.height) >= target) return i;
  }
  return 0;
}

function levelEnvelope(level: RasterLevel): [number, number, number, number] {
  const [a, , c, , e, f] = level.transform; // north-up: b = d = 0
  const x0 = c;
  const x1 = a * level.width + c;
  const y0 = f;
  const y1 = e * level.height + f;
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

/** One band of a RasterArray as row-major Float64, mask applied. */
function toBandFloat64(raster: RasterArray, band: number): Float64Array {
  const n = raster.width * raster.height;
  if (band < 0 || band >= raster.count)
    throw invalidInput(`band ${band} out of range (count=${raster.count})`);
  const out = new Float64Array(n);
  if ("bands" in raster) {
    const src = raster.bands[band]!;
    for (let i = 0; i < n; i++) out[i] = src[i]!;
  } else {
    const data = raster.data;
    const count = raster.count;
    for (let i = 0; i < n; i++) out[i] = data[i * count + band]!;
  }
  if (raster.mask) {
    const invalid = raster.nodata === null ? Number.NaN : raster.nodata;
    for (let i = 0; i < n; i++) if (raster.mask[i] === 0) out[i] = invalid;
  }
  return out;
}

async function windowFromTiff(
  tiff: GeoTIFF,
  q: WindowQuery,
  rt: RasterRuntime,
): Promise<RasterWindow> {
  rt.checkCancel();
  const crs = await loadCrs(tiff.crs as Parameters<typeof loadCrs>[0]);
  const levels = levelsFor(tiff);
  const levelIdx = pickLevelIndex(levels, q);
  const level = levels[levelIdx]!;

  let env: [number, number, number, number];
  if (q.bbox !== undefined) {
    validateBBox(q.bbox);
    if (crs === null || crs.epsg === undefined) {
      throw invalidInput(
        `unsupported raster CRS (${describeCrs(tiff.crs)}): cannot place a WGS84 bbox on it`,
        "supported: EPSG codes resolvable by @developmentseed/proj (UTM zones, EPSG:4326, EPSG:3857)",
      );
    }
    env = crs.isGeographic
      ? [q.bbox[0], q.bbox[1], q.bbox[2], q.bbox[3]]
      : bboxToCrsEnvelope(q.bbox, crs.projectFrom4326);
  } else {
    env = levelEnvelope(level);
  }

  // Pixel window: left/top floored, right/bottom ceiled, clamped to the image.
  const [a, , c, , e, f] = level.transform;
  const colOff = Math.max(0, Math.floor((env[0] - c) / a));
  const rowOff = Math.max(0, Math.floor((env[3] - f) / e));
  const width = Math.min(Math.ceil((env[2] - c) / a), level.width) - colOff;
  const height = Math.min(Math.ceil((env[1] - f) / e), level.height) - rowOff;
  if (width < 1 || height < 1) {
    throw invalidInput(
      `the bbox is outside the raster (or collapses to nothing) at level ${levelIdx}`,
    );
  }
  if (width * height * 8 > rt.memoryBudget) {
    throw quotaError(`window ${width}x${height} exceeds the ${rt.memoryBudget} byte memory budget`);
  }

  rt.checkCancel();
  let raster: RasterArray;
  try {
    raster = await level.read({ colOff, rowOff, width, height }, rt.signal);
  } catch (e) {
    if (e instanceof CtxError) throw e; // NETWORK / RANGE_UNSUPPORTED / QUOTA from the read path
    if (e instanceof Error && e.name === "WindowError") {
      throw invalidInput(`window is invalid or extends outside the image: ${e.message}`);
    }
    throw toCtxError(e, "DECODE");
  }

  const [ta, tb, tc, td, te, tf] = raster.transform;
  const x0 = ta * colOff + tb * rowOff + tc;
  const y0 = td * colOff + te * rowOff + tf;
  const transform = Float64Array.from([x0, ta, tb, y0, td, te]);
  return {
    values: toBandFloat64(raster, 0),
    width,
    height,
    transform,
    bbox: windowBbox4326(transform, width, height, crs),
    epsg: crs?.epsg,
    nodata: raster.nodata === null ? undefined : raster.nodata,
  };
}

/** WGS84 envelope of a pixel window, from its geotransform (the window's
 *  actual extent after clamping — not the requested bbox). */
function windowBbox4326(
  t: Float64Array,
  width: number,
  height: number,
  crs: { isGeographic: boolean; projectTo4326: (x: number, y: number) => [number, number] } | null,
): BBox {
  const [x0, ta, tb, y0, td, te] = t as unknown as [number, number, number, number, number, number];
  const x1 = x0 + ta * width + tb * height;
  const y1 = y0 + td * width + te * height;
  const west = Math.min(x0, x1);
  const east = Math.max(x0, x1);
  const north = Math.max(y0, y1);
  const south = Math.min(y0, y1);
  if (crs === null || crs.isGeographic) {
    return [west, south, east, north];
  }
  return transformBounds(crs.projectTo4326, west, south, east, north, { densifyPts: 8 });
}

async function windowFromBytes(
  bytes: ArrayBuffer,
  q: WindowQuery,
  rt: RasterRuntime,
): Promise<RasterWindow> {
  rt.checkCancel();
  let tiff: GeoTIFF;
  try {
    tiff = await GeoTIFF.fromArrayBuffer(bytes);
  } catch (e) {
    throw toCtxError(e, "DECODE");
  }
  return windowFromTiff(tiff, q, rt);
}

export function createRasterApi(rt: RasterRuntime): RasterApi {
  return {
    async load(item, opts = {}) {
      rt.checkCancel();
      const assetKey = opts.asset ?? defaultRasterAsset(item);
      if (assetKey === undefined) {
        throw notFound(
          `item ${item.id} has no raster asset to load`,
          'pass asset: "visual" (or another key from item.assets)',
        );
      }
      const extra = opts as { window?: unknown; level?: unknown };
      if (extra.window !== undefined || extra.level !== undefined) {
        // The whole-file fetch is the only path this slice implements; the
        // bbox/overview variant needs CogStream, which ctx.raster.window
        // already covers for reading.
        throw new CtxError("load({ window, level }) is not implemented yet", {
          code: "UNSUPPORTED",
          hint: "use ctx.raster.window(item, { bbox }) to read only what covers the AOI",
        });
      }
      const href = resolveAssetHref(item, assetKey);
      rt.log.info(`loading ${assetKey} of ${item.id}`, { href });
      const res = await fetch(href, { signal: rt.signal }).catch((e: unknown) => {
        throw toCtxError(e, "NETWORK");
      });
      if (!res.ok)
        throw networkError(
          `HTTP ${res.status} ${res.statusText} fetching ${href}`,
          "the CDN may be rate-limiting; retry in a moment",
        );
      const data = await res.arrayBuffer();
      if (data.byteLength > rt.memoryBudget) {
        throw quotaError(
          `${assetKey} of ${item.id} is ${(data.byteLength / 2 ** 20).toFixed(0)} MiB, over the ${(rt.memoryBudget / 2 ** 20).toFixed(0)} MiB memory budget`,
        );
      }
      rt.checkCancel();
      return { data, item, bytes: data.byteLength };
    },

    async window(source, q = {}) {
      rt.checkCancel();
      if (source instanceof ArrayBuffer) return windowFromBytes(source, q, rt);
      if (
        typeof source === "object" &&
        source !== null &&
        (source as CogBytes).data instanceof ArrayBuffer
      ) {
        const cogBytes = source as CogBytes;
        return windowFromBytes(cogBytes.data, q, rt);
      }
      const item = source as StacItem;
      const assetKey = q.asset ?? defaultRasterAsset(item);
      if (assetKey === undefined) {
        throw notFound(
          `item ${item.id} has no raster asset to read`,
          'pass asset: "red" (or another key from item.assets)',
        );
      }
      const href = resolveAssetHref(item, assetKey);
      const rangeSource = new HttpRangeSource(href);
      let tiff: GeoTIFF;
      try {
        tiff = await GeoTIFF.open({
          dataSource: rangeSource,
          headerSource: rangeSource,
          signal: rt.signal,
        });
      } catch (e) {
        if (e instanceof CtxError) throw e; // NETWORK / RANGE_UNSUPPORTED from HttpRangeSource
        throw toCtxError(e, "DECODE");
      }
      rt.log.info(`reading ${assetKey} of ${item.id}`, { href });
      return windowFromTiff(tiff, q, rt);
    },
  };
}

/** Local NDVI over aligned windows: ('nir' - 'red') / ('nir' + 'red'); 0/0
 *  denominators yield NaN. Internal to this slice — the script-facing surface
 *  for band math arrives with ctx.run.rasterCalculator (geolibre-wasm). */
export function computeNdvi(
  red: ArrayLike<number>,
  nir: ArrayLike<number>,
  mask?: ArrayLike<number> | null,
): Float64Array {
  if (red.length !== nir.length) {
    throw invalidInput(
      `ndvi: red (${red.length}) and nir (${nir.length}) must have the same length`,
    );
  }
  const out = new Float64Array(red.length);
  for (let i = 0; i < out.length; i++) {
    if (mask && !mask[i]) {
      out[i] = Number.NaN;
      continue;
    }
    const denom = nir[i]! + red[i]!;
    out[i] = denom === 0 ? Number.NaN : (nir[i]! - red[i]!) / denom;
  }
  return out;
}
