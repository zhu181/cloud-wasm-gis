// The custom COG render pipeline (docs/adr/0021): what the page uploads to the
// GPU per tile, and which shader modules turn those samples into colors.
//
// deck.gl's COGLayer infers a render pipeline from the sample format and only
// handles unsigned integers ("non-unsigned integers not yet supported"), so
// every float COG — the default of `ctx.raster.writeCOG` — failed to draw.
// This module takes over with `getTileData`/`renderTile`/`onTileUnload` props:
// unsigned 8/16-bit samples still upload as normalized textures, every other
// sample format uploads raw as a 32-bit float texture, and an explicit
// {min, max, nodata} from `ctx.map.addLayer` threads into the shader chain
// (no explicit range: the file's stored band-1 statistics, else identity).
//
// The pipeline owns the textures it creates: with user callbacks deck.gl no
// longer destroys tile textures, so `onTileUnload` does (criterion #93d).

import { Photometric } from "@cogeotiff/core";
import type { RasterModule } from "@developmentseed/deck.gl-raster/gpu-modules";
import {
  BlackIsZero,
  CMYKToRGB,
  Colormap,
  CreateTexture,
  FilterNoDataVal,
  GrayAlpha,
  LinearRescale,
  MaskTexture,
  Opaque,
  WhiteIsZero,
} from "@developmentseed/deck.gl-raster/gpu-modules";
import {
  ColorInterp,
  parseColormap,
  toPixelInterleaved,
  type DecoderPool,
  type GeoTIFF,
  type Overview,
  type RasterTypedArray,
} from "@developmentseed/geotiff";
import type { Device, Texture, TextureFormat } from "@luma.gl/core";

/** Explicit display range/nodata a script may pass to `ctx.map.addLayer` for
 *  COG bytes (docs/ctx-api.md §3b). Omitted fields leave the default alone. */
export interface CogStretch {
  min?: number;
  max?: number;
  nodata?: number;
}

/** The tag subset the pipeline reads — structural, so tests can fake a file.
 *  A real GeoTIFF's CachedPrimaryImageTags satisfies this. */
export interface CogTags {
  bitsPerSample: ArrayLike<number>;
  sampleFormat: ArrayLike<number> | null;
  samplesPerPixel: number;
  photometric: number;
  colorMap?: unknown;
  nodata: number | null;
}

export interface CogPipelineSource {
  cachedPrimaryImageTags: CogTags;
  maskImage: unknown;
  colorInterp: ArrayLike<string>;
  /** The file's GDALMetadata band statistics, 1-based band index (GeoTIFF's
   *  `storedStats`). Absent or null means the file stores none. */
  storedStats?: ReadonlyMap<number, { min: number | null; max: number | null }> | null;
}

/** Per-tile GPU allocations, counted so tests can watch for a leak (#93d). */
export interface CogTextureStats {
  created: number;
  destroyed: number;
}

/** The tile data the pipeline hands itself between getTileData and unload. */
export interface CogTileData {
  width: number;
  height: number;
  byteLength: number;
  texture: Texture;
  mask?: Texture;
}

/** The tile source the pipeline fetches through — either the full image or
 *  one of its overviews, whichever deck.gl's tile pyramid picked. */
type CogTileImage = Pick<GeoTIFF | Overview, "fetchTile">;

/** Whether the samples upload as a raw 32-bit float texture instead of a
 *  normalized one: everything except small unsigned integers, whose values a
 *  `sampler2D` can read directly from a unorm texture. */
function isFloatPath(tags: CogTags): boolean {
  const { sampleFormat, bitsPerSample } = tags;
  return !(
    sampleFormat !== null &&
    sampleFormat[0] === 1 /* SampleFormat.Uint */ &&
    (bitsPerSample[0] ?? 0) <= 16
  );
}

/** Build the shader chain for one COG source. Order matters and follows the
 *  library's own inference (render-pipeline.js): texture → alpha → nodata →
 *  stretch → mask → photometric conversion. */

/** An unresolved pipeline step: props may be functions of the tile data, the
 *  way deck.gl-geotiff's own inference resolves per-tile props at runtime.
 *  The public RasterModule type only allows concrete values, so the functions
 *  are resolved in renderTile before the pipeline leaves this module. */
type CogModuleStep = {
  module: RasterModule["module"];
  props?: Record<string, unknown>;
};

export function buildCogModules(
  source: CogPipelineSource,
  stretch?: CogStretch,
): { modules: CogModuleStep[]; float: boolean } {
  const tags = source.cachedPrimaryImageTags;
  const float = isFloatPath(tags);
  const maxVal = 2 ** (tags.bitsPerSample[0] ?? 8) - 1;
  const modules: CogModuleStep[] = [
    { module: CreateTexture, props: { textureName: (data: CogTileData) => data.texture } },
  ];

  const alpha = alphaModule(source);
  if (alpha) modules.push(alpha);

  const nodata = stretch?.nodata ?? tags.nodata;
  if (nodata !== null && nodata !== undefined) {
    modules.push({
      module: FilterNoDataVal,
      props: { value: float ? nodata : nodata / maxVal },
    });
  } else if (float) {
    // A float source with no nodata tag: NaN pixels are still invisible.
    modules.push({ module: FilterNoDataVal, props: { value: Number.NaN } });
  }

  const range = displayRange(source, stretch);
  if (range !== null) {
    modules.push({
      module: LinearRescale,
      props: {
        rescaleMin: float ? range.min : range.min / maxVal,
        rescaleMax: float ? range.max : range.max / maxVal,
      },
    });
  }

  if (source.maskImage !== null && source.maskImage !== undefined) {
    modules.push({
      module: MaskTexture,
      props: { maskTexture: (data: CogTileData) => data.mask },
    });
  }

  const toRGB = photometricModule(source, float);
  if (toRGB) modules.push(toRGB);

  return { modules, float };
}

/** The stretch precedence (issue #94): an explicit {min, max} from
 *  `addLayer` opts, else the file's stored band-1 statistics, else null
 *  (identity — no rescale module). A one-sided explicit range is not a range
 *  and falls through to the stored stats. Flat stats (min === max) would
 *  divide by zero, so they count as unusable. */
function displayRange(
  source: CogPipelineSource,
  stretch: CogStretch | undefined,
): { min: number; max: number } | null {
  if (stretch?.min !== undefined && stretch?.max !== undefined) {
    return { min: stretch.min, max: stretch.max };
  }
  const stats = source.storedStats?.get(1);
  if (stats?.min != null && stats.max != null && stats.max > stats.min) {
    return { min: stats.min, max: stats.max };
  }
  return null;
}

/** The module that sets alpha from the image's bands, or null when the
 *  texture's alpha channel is already right (alphaModule in render-pipeline.js). */
function alphaModule(source: CogPipelineSource): CogModuleStep | null {
  const { photometric, samplesPerPixel } = source.cachedPrimaryImageTags;
  switch (photometric) {
    case Photometric.Rgb:
      if (samplesPerPixel === 4 && source.colorInterp[3] !== ColorInterp.ALPHA) {
        return { module: Opaque };
      }
      return null;
    case Photometric.MinIsBlack:
    case Photometric.MinIsWhite:
      if (samplesPerPixel === 2 && source.colorInterp[1] === ColorInterp.ALPHA) {
        return { module: GrayAlpha };
      }
      return null;
    default:
      return null;
  }
}

/** The gray/color conversion module, or null for already-RGB textures. A
 *  palette/CMYK/Lab source cannot take the float path (its indices are
 *  unsigned small integers by definition), so those modules only appear on
 *  the unorm path — where the library's own inference would draw them too. */
function photometricModule(source: CogPipelineSource, float: boolean): CogModuleStep | null {
  const { photometric, samplesPerPixel } = source.cachedPrimaryImageTags;
  if (samplesPerPixel === 3 || samplesPerPixel === 4) return null;
  switch (photometric) {
    case Photometric.MinIsWhite:
      return { module: WhiteIsZero };
    case Photometric.MinIsBlack:
      return { module: BlackIsZero };
    case Photometric.Rgb:
      return null;
    case Photometric.Palette: {
      if (float) {
        throw new Error("palette COGs are unsigned-indexed and cannot take the float path");
      }
      const colorMap = source.cachedPrimaryImageTags.colorMap;
      if (!colorMap) {
        throw new Error("ColorMap is required for PhotometricInterpretation Palette");
      }
      return {
        module: Colormap,
        props: { colormapTexture: (data: { colormapTexture?: Texture }) => data.colormapTexture },
      };
    }
    case Photometric.Separated:
      return { module: CMYKToRGB };
    case Photometric.Ycbcr:
      return null; // the browser's image decoder already produced RGB
    case Photometric.Cielab:
      throw new Error("CIELAB COGs are not supported by the render pipeline");
    default:
      throw new Error(`Unsupported PhotometricInterpretation ${photometric}`);
  }
}

/** Expand a pixel-interleaved 3-band array to 4 channels without losing
 *  precision: the stock `addAlphaChannel` truncates floats to u8/u16. */
export function addAlphaChannelPreserving(
  data: RasterTypedArray,
  width: number,
  height: number,
): RasterTypedArray {
  const pixels = width * height;
  const Ctor = data.constructor as new (length: number) => RasterTypedArray;
  const out = new Ctor(pixels * 4);
  // Float arrays normalize alpha to 1; integer arrays to full scale, so the
  // unorm upload sees an opaque texture.
  const alphaMax =
    data instanceof Float32Array || data instanceof Float64Array
      ? 1
      : 2 ** (data.BYTES_PER_ELEMENT * 8) - 1;
  for (let p = 0; p < pixels; p++) {
    out[p * 4] = data[p * 3]!;
    out[p * 4 + 1] = data[p * 3 + 1]!;
    out[p * 4 + 2] = data[p * 3 + 2]!;
    out[p * 4 + 3] = alphaMax;
  }
  return out;
}

/** The full pipeline for one opened COG. `stats` is shared: the render target
 *  passes one object for every layer so a test can count all allocations. */
export function createCogTilePipeline(
  source: CogPipelineSource,
  stretch: CogStretch | undefined,
  stats: CogTextureStats,
): {
  getTileData: (
    image: CogTileImage,
    options: {
      device: Device;
      x: number;
      y: number;
      pool?: DecoderPool;
      signal?: AbortSignal;
    },
  ) => Promise<CogTileData | null>;
  renderTile: (data: CogTileData | null) => { renderPipeline: RasterModule[] } | null;
  onTileUnload: (tile: { content: CogTileData | null }) => void;
  destroy: () => void;
} {
  const { modules } = buildCogModules(source, stretch);
  const tags = source.cachedPrimaryImageTags;
  const float = isFloatPath(tags);
  const palette = tags.photometric === Photometric.Palette && (tags.samplesPerPixel ?? 1) < 3;
  let colormapTexture: Texture | null = null;

  const getTileData = async (
    image: CogTileImage,
    options: {
      device: Device;
      x: number;
      y: number;
      pool?: DecoderPool;
      signal?: AbortSignal;
    },
  ): Promise<CogTileData | null> => {
    const { device, x, y, pool, signal } = options;
    const tile = await image.fetchTile(x, y, { boundless: false, pool, signal });
    let array = tile.array;
    if (array.layout === "band-separate") {
      array = toPixelInterleaved(array);
    }
    const { width, height } = array;
    let data: RasterTypedArray = array.data;
    let channels = array.count;
    if (channels === 3) {
      // WebGL2 has no RGB texture format; expand to RGBA without truncating.
      data = addAlphaChannelPreserving(data, width, height) as typeof data;
      channels = 4;
    }

    let format: TextureFormat;
    let upload: RasterTypedArray = data;
    if (float) {
      // sampler2D cannot read sint/uint textures: upload raw 32-bit floats.
      upload = data instanceof Float32Array ? data : Float32Array.from(data);
      format = FLOAT_FORMATS[channels]!;
    } else {
      format = inferUnormFormat(channels, tags.bitsPerSample[0] ?? 8);
      const resolved = resolveUnormFormat(device, format, upload);
      format = resolved.format;
      upload = resolved.data;
    }
    const byteLength = upload.byteLength;

    const texture = device.createTexture({
      data: upload,
      format,
      width,
      height,
      sampler: samplerFor(device, format, palette),
    });

    let mask: Texture | undefined;
    let maskBytes = 0;
    if (array.mask !== null) {
      mask = device.createTexture({
        data: array.mask,
        format: "r8unorm",
        width,
        height,
        sampler: { minFilter: "nearest", magFilter: "nearest" },
      });
      maskBytes = array.mask.byteLength;
    }

    if (palette && colormapTexture === null) {
      const { data: sprite, width: w, height: h } = parseColormap(tags.colorMap as Uint16Array);
      colormapTexture = device.createTexture({
        dimension: "2d-array",
        data: sprite,
        format: "rgba8unorm",
        width: w,
        height: h,
        depth: 1,
        mipLevels: 1,
        sampler: {
          minFilter: "nearest",
          magFilter: "nearest",
          addressModeU: "clamp-to-edge",
          addressModeV: "clamp-to-edge",
          addressModeW: "clamp-to-edge",
        },
      });
    }

    stats.created++;
    return {
      width,
      height,
      byteLength: byteLength + maskBytes,
      texture,
      ...(mask !== undefined ? { mask } : {}),
      ...(palette ? { colormapTexture: colormapTexture! } : {}),
    } as CogTileData;
  };

  const renderTile = (data: CogTileData | null): { renderPipeline: RasterModule[] } | null => {
    if (data === null) return null;
    return { renderPipeline: modules.map((m) => resolveModuleProps(m, data)) };
  };

  const onTileUnload = (tile: { content: CogTileData | null }): void => {
    const data = tile.content;
    if (data === null || data === undefined) return;
    data.texture.destroy();
    data.mask?.destroy();
    // RasterTileset2D.finalize() calls this once per tile and then
    // super.finalize() calls it again for every cached tile; clearing the
    // content keeps the second pass a no-op (Texture.destroy is idempotent, but
    // the counter would otherwise drift).
    tile.content = null;
    stats.destroyed++;
  };

  const destroy = (): void => {
    colormapTexture?.destroy();
    colormapTexture = null;
  };

  return { getTileData, renderTile, onTileUnload, destroy };
}

/** One channel-count → float texture format, for the raw-float upload path. */
const FLOAT_FORMATS: Record<number, TextureFormat> = {
  1: "r32float",
  2: "rg32float",
  4: "rgba32float",
};

/** 32-bit float formats the device can't filter fall back to nearest: blocky
 *  but visible beats a broken texture. Unorm formats are always filterable. */
function samplerFor(
  device: Device,
  format: TextureFormat,
  palette: boolean,
): { minFilter: "nearest" | "linear"; magFilter: "nearest" | "linear" } {
  const nearest =
    palette || (format.includes("32float") && !device.features.has("float32-filterable"));
  return nearest
    ? { minFilter: "nearest", magFilter: "nearest" }
    : { minFilter: "linear", magFilter: "linear" };
}

/** inferTextureFormat's unorm half, local because the library only exports the
 *  package root subset (create-texture.js FORMAT_TABLE). */
function inferUnormFormat(channels: number, bits: number): TextureFormat {
  const key = `${channels}:unorm:${bits}`;
  const format = UNORM_FORMATS[key];
  if (!format) {
    throw new Error(`Unsupported unorm texture format for ${channels} bands at ${bits} bits`);
  }
  return format;
}

const UNORM_FORMATS: Record<string, TextureFormat> = {
  "1:unorm:8": "r8unorm",
  "2:unorm:8": "rg8unorm",
  "4:unorm:8": "rgba8unorm",
  "1:unorm:16": "r16unorm",
  "2:unorm:16": "rg16unorm",
  "4:unorm:16": "rgba16unorm",
};

/** Swap a 16-bit normalized format the device can't create for its 32-bit
 *  float counterpart, dividing by 65535 so shaders read the same 0-1 values
 *  (resolveTextureFormat in the library — not exported at its package root). */
function resolveUnormFormat(
  device: Device,
  format: TextureFormat,
  data: RasterTypedArray,
): { format: TextureFormat; data: Uint8Array | Float32Array } {
  const fallback = NORM16_FALLBACK_FORMATS[format];
  if (fallback === undefined || device.isTextureFormatSupported(format)) {
    return { format, data: data as Uint8Array };
  }
  const normalized = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) normalized[i] = data[i]! / 65535;
  return { format: fallback, data: normalized };
}

const NORM16_FALLBACK_FORMATS: Partial<Record<TextureFormat, TextureFormat>> = {
  r16unorm: "r32float",
  rg16unorm: "rg32float",
  rgba16unorm: "rgba32float",
};

/** If any module prop is a function, replace it with the resolved value
 *  (resolveModule in render-pipeline.js). */
function resolveModuleProps<T extends object>(m: CogModuleStep, data: T): RasterModule {
  const { module, props } = m;
  if (!props) return { module };
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    const newValue = typeof value === "function" ? value(data) : value;
    if (newValue !== undefined) resolved[key] = newValue;
  }
  return { module, props: resolved as never };
}
