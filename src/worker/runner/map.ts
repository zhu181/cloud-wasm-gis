// ctx.map — the render path (docs/ctx-api.md §3 "map"; docs/worker-protocol.md
// §2 `layer` message). A script hands the worker a one-band Float64 image plus
// the WGS84 bbox its pixels cover; the worker renders a PNG on an
// PNG (colour-mapped, NaN → transparent) and posts the bytes as a `layer`
// payload. The main thread mounts it and acknowledges with `layerAdded`;
// addLayer resolves with the main-thread layer id at that point.
//
// Why PNG and not a re-encoded COG: NDVI is a small single-band product and
// MapLibre's image source places it on the map by bbox with no COG machinery
// on the main thread. The COG payload kind stays in the protocol for layers
// that are already COGs (deck.gl COGLayer, the spike path).

import type { CogStretch, LayerPayload } from "../protocol.ts";
import type { BBox } from "../protocol.ts";
import { CtxError } from "./errors.ts";

/** NDVI ramp (docs/design/frontend-gis-prototype.md): brown → tan → yellow →
 *  green, matching the conventional vegetation index colours. */
const NDVI_STOPS: ReadonlyArray<readonly [number, readonly [number, number, number]]> = [
  [-1, [96, 70, 48]],
  [-0.2, [166, 132, 84]],
  [0, [214, 196, 146]],
  [0.2, [232, 226, 130]],
  [0.4, [154, 202, 84]],
  [0.6, [62, 160, 62]],
  [0.8, [24, 108, 44]],
  [1, [12, 62, 32]],
];

function ramp(value: number): [number, number, number] {
  if (value <= NDVI_STOPS[0]![0]) return [...NDVI_STOPS[0]![1]];
  for (let i = 1; i < NDVI_STOPS.length; i++) {
    const [x1, c1] = NDVI_STOPS[i]!;
    if (value <= x1) {
      const [x0, c0] = NDVI_STOPS[i - 1]!;
      const t = x1 === x0 ? 0 : (value - x0) / (x1 - x0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * t),
        Math.round(c0[1] + (c1[1] - c0[1]) * t),
        Math.round(c0[2] + (c1[2] - c0[2]) * t),
      ];
    }
  }
  return [...NDVI_STOPS[NDVI_STOPS.length - 1]![1]];
}

export interface RenderOptions {
  palette: "ndvi" | "gray";
  min?: number;
  max?: number;
  opacity?: number;
}

/** Renders one band to RGBA PNG bytes (pure JS encoder — no canvas needed, so
 *  it also runs under vitest/node). */
export function renderPng(
  values: Float64Array | ArrayLike<number>,
  width: number,
  height: number,
  opts: RenderOptions,
): ArrayBuffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`image dimensions must be positive integers, got ${width}x${height}`);
  }
  if (values.length !== width * height) {
    throw new Error(
      `image has ${values.length} values for ${width}x${height} pixels (expected ${width * height})`,
    );
  }
  const data = new Uint8ClampedArray(width * height * 4);

  let lo = opts.min;
  let hi = opts.max;
  if (lo === undefined || hi === undefined) {
    if (opts.palette === "ndvi") {
      lo = lo ?? -1;
      hi = hi ?? 1;
    } else {
      let min = Infinity;
      let max = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i]!;
        if (!Number.isFinite(v)) continue;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      lo = lo ?? (Number.isFinite(min) ? min : 0);
      hi = hi ?? (Number.isFinite(max) ? max : 1);
    }
  }
  const span = hi - lo === 0 ? 1 : hi - lo;
  const alpha = Math.round((opts.opacity ?? 1) * 255);

  for (let i = 0, p = 0; i < values.length; i++, p += 4) {
    const value = values[i]!;
    if (!Number.isFinite(value)) {
      data[p + 3] = 0; // NaN (nodata / 0-denominator) → transparent
      continue;
    }
    const t = Math.min(1, Math.max(0, (value - lo) / span));
    if (opts.palette === "ndvi") {
      const [r, g, b] = ramp(t * 2 - 1);
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
    } else {
      const gray = Math.round(t * 255);
      data[p] = gray;
      data[p + 1] = gray;
      data[p + 2] = gray;
    }
    data[p + 3] = alpha;
  }

  return encodePng(width, height, data);
}

/** Minimal PNG writer (8-bit RGBA, filter 0) — no dependency, no async. */
function encodePng(width: number, height: number, rgba: Uint8ClampedArray): ArrayBuffer {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = zlibStored(raw);

  const chunks: Uint8Array[] = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  chunks.push(pngChunk("IHDR", ihdr));
  chunks.push(pngChunk("IDAT", idat));
  chunks.push(pngChunk("IEND", new Uint8Array(0)));

  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer as ArrayBuffer;
}

function pngChunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  view.setUint32(8 + payload.byteLength, crc32(out.subarray(4, 8 + payload.byteLength)));
  return out;
}

/** zlib stream with stored (uncompressed) deflate blocks — valid zlib, cheap. */
function zlibStored(data: Uint8Array): Uint8Array {
  const BLOCK = 0xffff;
  const blocks = Math.max(1, Math.ceil(data.byteLength / BLOCK));
  const out = new Uint8Array(2 + blocks * 5 + data.byteLength + 4);
  out[0] = 0x78; // CMF: deflate, 32K window
  out[1] = 0x01; // FLG: no dict, fastest
  let offset = 2;
  for (let b = 0; b < blocks; b++) {
    const start = b * BLOCK;
    const length = Math.min(BLOCK, data.byteLength - start);
    out[offset++] = b === blocks - 1 ? 1 : 0; // BFINAL
    out[offset++] = length & 0xff;
    out[offset++] = (length >> 8) & 0xff;
    out[offset++] = ~length & 0xff;
    out[offset++] = (~length >> 8) & 0xff;
    out.set(data.subarray(start, start + length), offset);
    offset += length;
  }
  const adler = adler32(data);
  const view = new DataView(out.buffer);
  view.setUint32(offset, adler);
  return out.subarray(0, offset + 4);
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** The `layer` payload for COG bytes a script holds (protocol §2 `cog`).
 *  No bbox: the file carries its own georeferencing and the main thread's
 *  COGLayer reprojects from it, so nothing has to be parsed here — which is
 *  what keeps a COG layer from pulling the 6.8 MB lib wasm just to look at a
 *  header. */
export function cogLayerPayload(bytes: ArrayBuffer, stretch?: CogStretch): LayerPayload {
  // addLayer takes ownership: the bytes are transferred to the page, which
  // detaches the script's buffer (docs/ctx-api.md §3b, worker-protocol §2).
  // Refuse before posting, so a reused buffer names its cause instead of
  // reaching a decoder as an empty file.
  if (bytes.byteLength === 0) {
    throw new CtxError("these bytes were already handed to addLayer; load them again", {
      code: "INVALID_INPUT",
      hint: "addLayer consumes the ArrayBuffer it is given (docs/ctx-api.md §3b); re-read the asset to draw it again",
    });
  }
  return { kind: "cog", bytes, ...(stretch !== undefined ? { stretch } : {}) };
}

/** The `layer` payload for one rendered image (protocol §2). */
export function pngLayerPayload(
  values: Float64Array | ArrayLike<number>,
  width: number,
  height: number,
  bbox: BBox,
  opts: RenderOptions,
): LayerPayload {
  return { kind: "png", png: renderPng(values, width, height, opts), bbox };
}

/** Bytes a layer payload retains on the page after the transfer (#70): the
 *  COG file, the PNG, or a GeoJSON collection's UTF-8 body. Counted by the
 *  run ledger, because a transferred buffer is still memory the tab holds. */
export function payloadBytes(payload: LayerPayload): number {
  switch (payload.kind) {
    case "cog":
      return payload.bytes.byteLength;
    case "png":
      return payload.png.byteLength;
    case "geojson":
      return new TextEncoder().encode(JSON.stringify(payload.fc)).byteLength;
  }
}
