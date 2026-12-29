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
import type { GeoTiffReader } from "geolibre-wasm";
import type { LogApi, RasterApi, RasterHandle, RasterWindow } from "../../editor/ctx.d.ts";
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
import type { BudgetLedger } from "./budget.ts";
import { ensureLib } from "./kernel.ts";
import { bboxToCrsEnvelope, loadCrs } from "./proj.ts";
import { HttpRangeSource } from "./range-source.ts";
import { defaultRasterAsset, resolveAssetHref, validateBBox } from "./stac.ts";

export interface RasterRuntime {
  checkCancel(): void;
  signal: AbortSignal;
  log: LogApi;
  memoryBudget: number;
  /** Optional thin backend (ADR-0011). When set, reads of CDSE assets go
   *  through its `/api/fetch` byte proxy instead of the browser's origin. */
  backendUrl?: string | null;
  /** Registers work to run when the script ends, cancelled or not (§9, §10
   *  rule 5). The runner uses it to dispose raster handles a script leaked. */
  onCleanup?: (release: () => void) => void;
  /** A script read an item's bytes (#76 provenance: the tool item's parents). */
  onItemRead?: (itemId: string) => void;
  /** The run's total-memory ledger (#70). When present, every retained
   *  allocation registers here as well as in its own local cap — so ten
   *  handles that are each fine can still exceed the budget together. */
  budget?: BudgetLedger | undefined;
}

export interface WindowQuery {
  asset?: string;
  bbox?: BBox;
  level?: number;
  size?: number;
}

/** State behind one script-facing RasterHandle. It stays here rather than on
 *  the handle so a script cannot free the wasm reader twice or swap it out. */
interface HandleRecord {
  reader: GeoTiffReader;
  /** Bytes this handle counts against the memory budget (§9). */
  cost: number;
  /** Releases the handle's share of the run ledger (#70). */
  release?: (() => void) | undefined;
  disposed: boolean;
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

function levelEnvelope(level: {
  width: number;
  height: number;
  transform: ArrayLike<number>;
}): [number, number, number, number] {
  // north-up: b = d = 0
  const a = level.transform[0] ?? 0;
  const c = level.transform[2] ?? 0;
  const e = level.transform[4] ?? 0;
  const f = level.transform[5] ?? 0;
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

interface Rect {
  colOff: number;
  rowOff: number;
  width: number;
  height: number;
}

/** WGS84 bbox (or the whole level) → pixel window, floored at the top-left and
 *  ceiled at the bottom-right, clamped to the image and budget-checked. Shared
 *  by the COG path and the whole-file plain-GTiff path. */
function pixelWindow(
  level: { width: number; height: number; transform: ArrayLike<number> },
  crs: { epsg?: number | undefined; isGeographic: boolean; projectFrom4326: unknown } | null,
  q: WindowQuery,
  levelIdx: number,
  rt: RasterRuntime,
  crsLabel = "unknown",
): Rect {
  let env: [number, number, number, number];
  if (q.bbox !== undefined) {
    validateBBox(q.bbox);
    if (crs === null || crs.epsg === undefined) {
      throw invalidInput(
        `unsupported raster CRS (${crsLabel}): cannot place a WGS84 bbox on it`,
        "supported: EPSG codes resolvable by @developmentseed/proj (UTM zones, EPSG:4326, EPSG:3857)",
      );
    }
    const bbox = q.bbox;
    env = crs.isGeographic
      ? [bbox[0], bbox[1], bbox[2], bbox[3]]
      : bboxToCrsEnvelope(bbox, crs.projectFrom4326 as (x: number, y: number) => [number, number]);
  } else {
    env = levelEnvelope(level);
  }

  const a = level.transform[0] ?? 0;
  const c = level.transform[2] ?? 0;
  const e = level.transform[4] ?? 0;
  const f = level.transform[5] ?? 0;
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
  return { colOff, rowOff, width, height };
}

/** Geotransform of the pixel window: [x0, a, b, y0, d, e]. */
function windowTransform(
  levelTransform: ArrayLike<number>,
  colOff: number,
  rowOff: number,
): Float64Array {
  const ta = levelTransform[0] ?? 0;
  const tb = levelTransform[1] ?? 0;
  const tc = levelTransform[2] ?? 0;
  const td = levelTransform[3] ?? 0;
  const te = levelTransform[4] ?? 0;
  const tf = levelTransform[5] ?? 0;
  const x0 = ta * colOff + tb * rowOff + tc;
  const y0 = td * colOff + te * rowOff + tf;
  return Float64Array.from([x0, ta, tb, y0, td, te]);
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

  const rect = pixelWindow(level, crs, q, levelIdx, rt, describeCrs(tiff.crs));
  const { colOff, rowOff, width, height } = rect;

  rt.checkCancel();
  let raster: RasterArray;
  try {
    raster = await level.read({ colOff, rowOff, width, height }, rt.signal);
  } catch (e) {
    if (e instanceof CtxError) throw e; // NETWORK / RANGE_UNSUPPORTED / QUOTA from the read path
    // Not tiled: let windowFromBytes retry with the whole-file reader.
    if (e instanceof Error && /not tiled/i.test(e.message)) throw e;
    if (e instanceof Error && e.name === "WindowError") {
      throw invalidInput(`window is invalid or extends outside the image: ${e.message}`);
    }
    throw toCtxError(e, "DECODE");
  }

  const transform = windowTransform(level.transform, colOff, rowOff);
  return {
    values: toBandFloat64(raster, 0),
    width,
    height,
    transform,
    /** Ground sample distance of the returned pixels, in the raster's CRS units
     *  (degrees for a geographic CRS). Derived from `transform[1]`: the actual
     *  resolution of `values`, which may be coarser than the `size` requested
     *  when `window()` fell back to an overview level. */
    pixelSize: Math.abs(transform[1] ?? 0),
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
  // The COG reader only handles tiled images, and it may fail either when the
  // TIFF is opened or on the first tile read. An openEO `save_result("GTiff")`
  // asset is a striped GeoTIFF (docs/ctx-api.md §6b), so "not tiled" is the cue
  // to decode the whole file with geolibre's reader instead of failing.
  const notTiled = (e: unknown): boolean =>
    /not tiled|no tiles/i.test(String((e as Error)?.message ?? e));
  try {
    const tiff = await GeoTIFF.fromArrayBuffer(bytes);
    return await windowFromTiff(tiff, q, rt);
  } catch (e) {
    if (!notTiled(e)) throw e instanceof CtxError ? e : toCtxError(e, "DECODE");
  }
  rt.log.debug("whole-file GTiff is not tiled; decoding it with the geolibre reader");
  return windowFromPlainTiff(bytes, q, rt);
}

/** Whole-file decode for a GTiff the COG reader refuses (no tiles — a plain
 *  striped GeoTIFF). geolibre-wasm parses the whole file and hands back one
 *  f64 band; the window is sliced out in JS afterwards, so the cost is the
 *  full image, which the memory budget already guards. */
async function windowFromPlainTiff(
  bytes: ArrayBuffer,
  q: WindowQuery,
  rt: RasterRuntime,
): Promise<RasterWindow> {
  rt.checkCancel();
  const lib = await ensureLib(rt);
  rt.checkCancel();

  const reader = new lib.GeoTiffReader(new Uint8Array(bytes));
  try {
    const width0 = reader.width;
    const height0 = reader.height;
    if (width0 * height0 * 8 > rt.memoryBudget) {
      throw quotaError(
        `this GTiff is ${width0}x${height0}, over the ${rt.memoryBudget} byte memory budget to decode whole`,
        "read a COG instead, or window it through the backend proxy",
      );
    }
    // geolibre order is [x_origin, px_w, row_rot, y_origin, col_rot, px_h];
    // this module works in the TIFF order [a, b, c, d, e, f].
    const t = reader.geo_transform();
    const transform = Float64Array.from([
      t[1] ?? 0,
      t[2] ?? 0,
      t[0] ?? 0,
      t[4] ?? 0,
      t[5] ?? 0,
      t[3] ?? 0,
    ]);
    const level = { width: width0, height: height0, transform };
    const crs = await loadCrs(reader.epsg);
    const { colOff, rowOff, width, height } = pixelWindow(
      level,
      crs,
      q,
      0,
      rt,
      describeCrs(reader.epsg ?? reader.proj_string),
    );

    rt.checkCancel();
    const band = reader.read_band_f64(0); // row-major, whole image
    const values = new Float64Array(width * height);
    for (let row = 0; row < height; row++) {
      const from = (row + rowOff) * width0 + colOff;
      for (let col = 0; col < width; col++)
        values[row * width + col] = band[from + col] ?? Number.NaN;
    }
    const winTransform = windowTransform(transform, colOff, rowOff);
    return {
      values,
      width,
      height,
      transform: winTransform,
      /** Ground sample distance of the returned pixels, in the raster's CRS units
       *  (degrees for a geographic CRS). Derived from `winTransform[1]`: the
       *  actual resolution of `values`, which may be coarser than the `size`
       *  requested when `window()` fell back to an overview level. */
      pixelSize: Math.abs(winTransform[1] ?? 0),
      bbox: windowBbox4326(winTransform, width, height, crs),
      epsg: crs?.epsg,
      nodata: reader.nodata,
    };
  } finally {
    reader.free();
  }
}

/** Host the browser cannot read directly: CDSE's presigned S3 endpoints refuse
 *  the CORS preflight a Range request triggers. The openEO API host is
 *  deliberately excluded — it is CORS-open, so `ctx.openeo` talks to it
 *  directly (docs/thin-backend.md §3, the two-way criterion). */
const CDSE_S3_HOST_SUFFIX = ".dataspace.copernicus.eu";
const CDSE_API_HOST = "openeo.dataspace.copernicus.eu";

/**
 * The URL to actually read an asset from: the href itself, or — when a thin
 * backend is configured and the asset host is CORS-closed — that backend's
 * byte proxy. Without a backend nothing changes, so a backend-less deploy
 * keeps failing on those assets exactly as documented, never silently
 * half-working. `corsClosedHosts` lists the CORS-closed host suffixes and
 * defaults to CDSE's; the openEO API host stays direct regardless.
 */
export function assetUrl(
  href: string,
  backendUrl: string | null | undefined,
  corsClosedHosts: readonly string[] = [CDSE_S3_HOST_SUFFIX],
): string {
  // `null`/`undefined` mean no backend; the empty string is the same-origin
  // backend (`/api/fetch`), which a truthiness check would silently lose.
  if (backendUrl === null || backendUrl === undefined) return href;
  let host: string;
  try {
    host = new URL(href).hostname;
  } catch {
    return href; // not a URL we can reason about: leave the error to fetch
  }
  const corsClosed =
    host !== CDSE_API_HOST && corsClosedHosts.some((suffix) => host.endsWith(suffix));
  if (!corsClosed) return href;
  return `${backendUrl}/api/fetch?url=${encodeURIComponent(href)}`;
}

export function createRasterApi(rt: RasterRuntime): RasterApi {
  // Handles are plain objects; the wasm reader stays in here, so a script can
  // only dispose it — never free it out from under a later readBand/stats.
  // Live handles count against the memory budget (§9) and are released at run
  // end even if the script forgets (§10 rule 5).
  const handles = new WeakMap<RasterHandle, HandleRecord>();
  const live = new Set<HandleRecord>();
  let liveBytes = 0;

  const release = (handle: RasterHandle): void => {
    const record = handles.get(handle);
    if (!record || record.disposed) return;
    record.disposed = true;
    live.delete(record);
    liveBytes -= record.cost;
    record.release?.();
    record.reader.free();
  };

  rt.onCleanup?.(() => {
    for (const record of [...live]) {
      record.disposed = true;
      record.release?.();
      record.reader.free();
    }
    live.clear();
    liveBytes = 0;
  });

  const recordOf = (handle: RasterHandle): HandleRecord => {
    const record = handles.get(handle);
    if (!record) {
      throw invalidInput(
        "this is not a raster handle",
        "open the bytes first: const handle = await ctx.raster.open(bytes)",
      );
    }
    if (record.disposed) {
      throw invalidInput(
        "this raster handle was disposed",
        "open the bytes again with ctx.raster.open(...)",
      );
    }
    return record;
  };

  /** One band as row-major f64 — the shared body of readBand and stats. */
  const bandValues = (handle: RasterHandle, band: number): Float64Array => {
    rt.checkCancel();
    const reader = recordOf(handle).reader;
    if (!Number.isInteger(band) || band < 0 || band >= reader.bands) {
      throw invalidInput(
        `band ${String(band)} is out of range (the raster has ${reader.bands} band(s))`,
        "bands are zero-based: 0 is the first band",
      );
    }
    const cost = reader.width * reader.height * 8;
    if (cost > rt.memoryBudget) {
      throw quotaError(
        `reading a ${reader.width}x${reader.height} band needs ${(cost / 2 ** 20).toFixed(0)} MiB, over the ${(rt.memoryBudget / 2 ** 20).toFixed(0)} MiB memory budget`,
        "window a smaller area instead of reading the whole band",
      );
    }
    rt.checkCancel();
    try {
      const values = reader.read_band_f64(band); // a copy out of wasm memory
      // #75: band reads are normalized — every pixel equal to the file's
      // nodata becomes NaN, so a script never branches on a sentinel it has
      // to look up first. The handle still reports the original nodata.
      const { nodata } = reader;
      if (nodata !== undefined) {
        for (let i = 0; i < values.length; i++) {
          if (values[i] === nodata) values[i] = Number.NaN;
        }
      }
      return values;
    } catch (e) {
      throw toCtxError(e, "DECODE");
    }
  };

  const encodeCog = async (q: {
    values: Float64Array;
    width: number;
    height: number;
    bands?: number;
    epsg: number;
    transform: Float64Array;
    nodata?: number;
    compression?: "deflate" | "lzw" | "none";
    dtype?: "f64" | "u8" | "u16";
  }): Promise<ArrayBuffer> => {
    rt.checkCancel();
    const width = cogSize(q.width, "width");
    const height = cogSize(q.height, "height");
    const bands = q.bands === undefined ? 1 : cogSize(q.bands, "bands");
    const samples = width * height * bands;
    if (!q.values || q.values.length !== samples) {
      throw invalidInput(
        `writeCOG: ${q.values?.length ?? 0} values do not fill ${width}x${height} x ${bands} band(s) = ${samples}`,
        "values are row-major pixels, band-interleaved when bands > 1",
      );
    }
    if (!Number.isInteger(q.epsg) || q.epsg < 1 || q.epsg > 65535) {
      throw invalidInput(
        `writeCOG: epsg must be an integer 1..65535 (got ${String(q.epsg)})`,
        "a window whose CRS has no EPSG code cannot be encoded; reproject it first",
      );
    }
    // RasterWindow.transform is already [x0, pxW, rowRot, y0, colRot, pxH],
    // the order CogBuilder.set_geo_transform wants, so it passes through.
    const transform = q.transform;
    if (!transform || transform.length !== 6) {
      throw invalidInput(
        "writeCOG: transform must be the 6-value geotransform [x0, pxW, rowRot, y0, colRot, pxH]",
        "window.transform is already in that order — pass it straight through",
      );
    }
    if (transform[1] === 0 || transform[5] === 0) {
      throw invalidInput("writeCOG: transform has a zero pixel size");
    }
    // A COG's georeferencing is ModelPixelScale + ModelTiepoint, which cannot
    // express rotation: the writer would silently drop transform[2]/[4].
    if ((transform[2] ?? 0) !== 0 || (transform[4] ?? 0) !== 0) {
      throw invalidInput(
        "writeCOG: a rotated geotransform cannot be encoded (ModelPixelScale has no rotation term)",
        "resample the window to a north-up grid first",
      );
    }
    const compression = q.compression ?? "deflate";
    if (compression !== "deflate" && compression !== "lzw" && compression !== "none") {
      throw invalidInput(
        `writeCOG: unsupported compression "${String(compression)}"`,
        'supported: "deflate", "lzw", "none"',
      );
    }
    if (q.nodata !== undefined && !Number.isFinite(q.nodata)) {
      throw invalidInput(`writeCOG: nodata must be a finite number (got ${String(q.nodata)})`);
    }
    // deck.gl's COGLayer infers a render pipeline from the sample format and
    // only handles unsigned integers, so a drawable COG used to need u8/u16
    // samples. The custom render pipeline (docs/adr/0021) uploads every other
    // format as 32-bit floats, so f64 stays the default: it is the lossless
    // export/round-trip encoding of a Float64Array window and draws directly.
    const dtype = q.dtype ?? "f64";
    if (dtype !== "f64" && dtype !== "u8" && dtype !== "u16") {
      throw invalidInput(
        `writeCOG: unsupported dtype "${String(dtype)}"`,
        'supported: "f64" (lossless, for export), "u8"/"u16" (whole numbers, drawable)',
      );
    }
    const integerMax = dtype === "u8" ? 255 : dtype === "u16" ? 65535 : 0;
    if (dtype !== "f64") {
      for (let i = 0; i < q.values.length; i++) {
        const v = q.values[i];
        if (!Number.isInteger(v) || v < 0 || v > integerMax) {
          throw invalidInput(
            `writeCOG: dtype "${dtype}" stores whole numbers 0..${integerMax}; value ${String(v)} at index ${i} is outside that range`,
            `quantize the window first (Math.round) or keep the raw values with dtype "f64"`,
          );
        }
      }
      if (
        q.nodata !== undefined &&
        (!Number.isInteger(q.nodata) || q.nodata < 0 || q.nodata > integerMax)
      ) {
        throw invalidInput(
          `writeCOG: dtype "${dtype}" cannot store nodata ${String(q.nodata)} (whole numbers 0..${integerMax})`,
        );
      }
    }
    if (samples * 8 > rt.memoryBudget) {
      throw quotaError(
        `writeCOG: ${width}x${height} x ${bands} band(s) is ${((samples * 8) / 2 ** 20).toFixed(0)} MiB, over the ${(rt.memoryBudget / 2 ** 20).toFixed(0)} MiB memory budget`,
      );
    }

    const lib = await ensureLib(rt);
    rt.checkCancel();
    const builder = new lib.CogBuilder(width, height, bands);
    try {
      builder.set_epsg(q.epsg);
      builder.set_geo_transform(Float64Array.from(transform));
      if (q.nodata !== undefined) builder.set_nodata(q.nodata);
      builder.set_compression(compression);
      rt.checkCancel();
      const encoded =
        dtype === "u8"
          ? builder.write_u8(Uint8Array.from(q.values))
          : dtype === "u16"
            ? builder.write_u16(Uint16Array.from(q.values))
            : builder.write_f64(Float64Array.from(q.values));
      if (encoded.byteLength > rt.memoryBudget) {
        throw quotaError(
          `writeCOG: the encoded COG is ${(encoded.byteLength / 2 ** 20).toFixed(0)} MiB, over the ${(rt.memoryBudget / 2 ** 20).toFixed(0)} MiB memory budget`,
        );
      }
      rt.log.debug(
        `encoded ${width}x${height} x ${bands} band(s) as a ${compression} ${dtype} COG`,
        {
          bytes: encoded.byteLength,
        },
      );
      // A standalone ArrayBuffer (not a view into the wasm heap) is what the
      // script can keep, post to ctx.map.addLayer, or export.
      return encoded.slice().buffer;
    } finally {
      builder.free();
    }
  };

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
      // #75: window/level are implemented — the whole file is fetched (the
      // same cost as a plain load, so the budget check below is honest), the
      // requested window is decoded, and it is re-encoded as a f64 COG the
      // script can hand straight to ctx.map.addLayer. Range-read economics
      // stay in ctx.raster.window; this path exists so addLayer can take a
      // subset without a second full-size layer in between.
      const href = resolveAssetHref(item, assetKey);
      const readFrom = assetUrl(href, rt.backendUrl);
      rt.log.info(`loading ${assetKey} of ${item.id}`, {
        href,
        via: readFrom === href ? "direct" : "backend proxy",
      });
      const res = await fetch(readFrom, { signal: rt.signal }).catch((e: unknown) => {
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
      if (extra.window !== undefined || extra.level !== undefined) {
        if (extra.window !== undefined) validateBBox(extra.window as BBox);
        const win = await windowFromBytes(
          data,
          {
            bbox: extra.window as BBox | undefined,
            level: extra.level as number | undefined,
          },
          rt,
        );
        if (win.epsg === undefined) {
          throw invalidInput(
            `load({ window }): ${assetKey} of ${item.id} has no EPSG code, so the window cannot be georeferenced`,
            "read it with ctx.raster.window() instead — the values do not need a CRS",
          );
        }
        const cog = await encodeCog({
          values: win.values,
          width: win.width,
          height: win.height,
          epsg: win.epsg,
          transform: win.transform,
          nodata: win.nodata,
        });
        rt.onItemRead?.(item.id); // provenance: the whole file was read
        rt.log.info(
          `windowed load: ${win.width}x${win.height} of ${assetKey} of ${item.id} as a ${cog.byteLength} byte COG`,
        );
        return { data: cog, item, bytes: cog.byteLength };
      }
      rt.onItemRead?.(item.id);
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
      const readFrom = assetUrl(href, rt.backendUrl);
      if (readFrom !== href) rt.log.debug(`probing ${item.id} through the backend byte proxy`);
      const rangeSource = new HttpRangeSource(readFrom);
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
      const window = await windowFromTiff(tiff, q, rt);
      rt.onItemRead?.(item.id);
      return window;
    },

    async open(source) {
      rt.checkCancel();
      const data = source instanceof ArrayBuffer ? source : (source as CogBytes | null)?.data;
      if (!(data instanceof ArrayBuffer)) {
        throw invalidInput(
          "open() takes COG bytes (a CogBytes or an ArrayBuffer)",
          "pass window bytes, or `(await ctx.raster.load(item)).data`",
        );
      }
      const lib = await ensureLib(rt);
      rt.checkCancel();
      let reader: GeoTiffReader;
      try {
        reader = new lib.GeoTiffReader(new Uint8Array(data));
      } catch (e) {
        throw toCtxError(e, "DECODE");
      }
      const width = reader.width;
      const height = reader.height;
      const bands = reader.bands;
      const cost = width * height * bands * 8;
      const overBudget = (): CtxError =>
        quotaError(
          liveBytes > 0
            ? `open: ${width}x${height} x ${bands} band(s) is ${(cost / 2 ** 20).toFixed(0)} MiB and ${(liveBytes / 2 ** 20).toFixed(0)} MiB of handles are already open, over the ${(rt.memoryBudget / 2 ** 20).toFixed(0)} MiB memory budget`
            : `open: ${width}x${height} x ${bands} band(s) is ${(cost / 2 ** 20).toFixed(0)} MiB, over the ${(rt.memoryBudget / 2 ** 20).toFixed(0)} MiB memory budget`,
          "dispose handles you are done with, or open a smaller raster",
        );
      if (cost > rt.memoryBudget || liveBytes + cost > rt.memoryBudget) {
        reader.free();
        throw overBudget();
      }
      const handle: RasterHandle = {
        width,
        height,
        bands,
        epsg: reader.epsg,
        nodata: reader.nodata,
        transform: Float64Array.from(reader.geo_transform()),
        dispose: () => release(handle),
      };
      // #70: the run ledger counts this handle too. Reserved after the local
      // cap passed, and its release rides on dispose/run end.
      const releaseBudget = rt.budget?.reserve(`raster handle ${width}x${height}`, cost);
      const record: HandleRecord = { reader, cost, release: releaseBudget, disposed: false };
      handles.set(handle, record);
      live.add(record);
      liveBytes += cost;
      rt.log.debug(`opened ${width}x${height} x ${bands} band(s) COG`, { bytes: data.byteLength });
      return handle;
    },

    readBand(handle, band) {
      return bandValues(handle, band);
    },

    stats(handle, band = 0) {
      const values = bandValues(handle, band);
      const { nodata } = recordOf(handle).reader;
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      let sum = 0;
      let valid = 0;
      for (const value of values) {
        if (Number.isNaN(value) || (nodata !== undefined && value === nodata)) continue;
        if (value < min) min = value;
        if (value > max) max = value;
        sum += value;
        valid += 1;
      }
      if (valid === 0) {
        throw invalidInput(
          `stats: band ${band} has no valid pixels (every value is NaN or nodata)`,
          "mask the no-data area out, or read the band with readBand()",
        );
      }
      return { min, max, mean: sum / valid, valid };
    },

    writeCOG: (q) => encodeCog(q),
  };

  /** The body of writeCOG, shared with the windowed load path (#75): a
   *  window re-encoded as a f64 COG is exactly a writeCOG of itself. */
}

/** writeCOG dimensions: integers above zero, rejected here rather than handed
 *  to the wasm builder as a raster it would encode silently wrong. */
function cogSize(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw invalidInput(`writeCOG: ${what} must be a positive integer (got ${String(value)})`);
  }
  return value;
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
