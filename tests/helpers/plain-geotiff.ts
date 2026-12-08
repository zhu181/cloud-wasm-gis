// A minimal GeoTIFF writer for tests: striped, uncompressed, IEEE-float,
// EPSG:4326. It is deliberately *not* a COG (no tiles, no overviews, a single
// strip) because that is what an openEO `save_result("GTiff")` asset is
// (docs/ctx-api.md §6b): the fixture must exercise the whole-file decode path,
// not the tiled COG path.

export const PLAIN_TIFF = {
  width: 4,
  height: 3,
  /** Row-major, north-up: row 0 is the northern edge. */
  values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  /** Pixel size in degrees and the top-left corner. */
  scale: [0.1, 0.1],
  origin: [10, 20.3],
  /** Envelope of the whole image: [10, 20, 10.4, 20.3]. */
  bbox: [10, 20, 10.4, 20.3] as const,
  nodata: -9999,
};

const TYPE_ASCII = 2;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_DOUBLE = 12;

/** A TIFF tag plus the payload it points at, when the payload is > 4 bytes. */
interface Tag {
  id: number;
  type: number;
  count: number;
  /** Short payload rendered inline in the value slot. */
  inline?: number;
  /** Larger payload, placed after the IFD and pointed at by offset. */
  payload?: Uint8Array;
}

const ascii = (text: string): Uint8Array => {
  const bytes = new Uint8Array(text.length + 1);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
};

const shorts = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => {
    view.setUint16(i * 2, value, true);
  });
  return out;
};

const doubles = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => {
    view.setFloat64(i * 8, value, true);
  });
  return out;
};

const floats = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => {
    view.setFloat32(i * 4, value, true);
  });
  return out;
};

/** Re-lays a width x height grid into one square tile, zero padded. */
function padToTile(
  values: readonly number[],
  width: number,
  height: number,
  tile: number,
): number[] {
  const out = new Array<number>(tile * tile).fill(0);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) out[row * tile + col] = values[row * width + col]!;
  }
  return out;
}

/** Builds the GeoTIFF as little-endian classic TIFF bytes, ready for
 *  `ctx.raster.window(bytes)`. */
export function buildPlainGeoTiff(opts: { tiled?: boolean } = {}): ArrayBuffer {
  const { width, height, values, scale, origin, nodata } = PLAIN_TIFF;
  const tiled = opts.tiled === true;
  const tile = 16;
  // A tiled fixture is one 16x16 tile with the 4x3 image in its top-left
  // corner; a striped one is a single 4x3 strip. Neither is a COG.
  const pixels = tiled ? floats(padToTile(values, width, height, tile)) : floats(values);

  const tags: Tag[] = [
    { id: 256, type: TYPE_LONG, count: 1, inline: width },
    { id: 257, type: TYPE_LONG, count: 1, inline: height },
    { id: 258, type: TYPE_SHORT, count: 1, inline: 32 }, // 32-bit samples
    { id: 259, type: TYPE_SHORT, count: 1, inline: 1 }, // uncompressed
    { id: 262, type: TYPE_SHORT, count: 1, inline: 1 }, // BlackIsZero
    tiled
      ? { id: 324, type: TYPE_LONG, count: 1, payload: pixels } // TileOffsets
      : { id: 273, type: TYPE_LONG, count: 1, payload: pixels }, // StripOffsets
    { id: 277, type: TYPE_SHORT, count: 1, inline: 1 }, // SamplesPerPixel
    ...(tiled
      ? [
          { id: 322, type: TYPE_LONG, count: 1, inline: tile }, // TileWidth
          { id: 323, type: TYPE_LONG, count: 1, inline: tile }, // TileLength
          { id: 325, type: TYPE_LONG, count: 1, inline: pixels.length }, // TileByteCounts
        ]
      : [
          { id: 278, type: TYPE_LONG, count: 1, inline: height }, // RowsPerStrip
          { id: 279, type: TYPE_LONG, count: 1, inline: pixels.length }, // StripByteCounts
        ]),
    { id: 284, type: TYPE_SHORT, count: 1, inline: 1 }, // PlanarConfig: chunky
    { id: 339, type: TYPE_SHORT, count: 1, inline: 3 }, // SampleFormat: IEEE float
    { id: 33550, type: TYPE_DOUBLE, count: 3, payload: doubles([scale[0]!, scale[1]!, 0]) },
    {
      id: 33922,
      type: TYPE_DOUBLE,
      count: 6,
      payload: doubles([0, 0, 0, origin[0]!, origin[1]!, 0]),
    },
    {
      id: 34735,
      type: TYPE_SHORT,
      count: 12, // header (4) + two keys (4 each)
      payload: shorts([1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326]),
    },
    {
      id: 42113,
      type: TYPE_ASCII,
      count: String(nodata).length + 1,
      payload: ascii(String(nodata)),
    },
  ];

  tags.sort((a, b) => a.id - b.id); // TIFF requires ascending tag ids
  const ifdOffset = 8;
  const ifdSize = 2 + 12 * tags.length + 4;

  // First pass places every payload, second pass writes it: offsets are needed
  // by the IFD entries, which are written before the payloads.
  let cursor = ifdOffset + ifdSize;
  const placed = new Map<Tag, number>();
  for (const tag of tags) {
    if (!tag.payload) continue;
    cursor = (cursor + 7) & ~7; // keep doubles 8-byte aligned
    placed.set(tag, cursor);
    cursor += tag.payload.length;
  }

  const buffer = new ArrayBuffer(cursor);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  bytes[0] = 0x49; // "II": little endian
  bytes[1] = 0x49;
  view.setUint16(2, 42, true); // classic TIFF magic
  view.setUint32(4, ifdOffset, true);

  view.setUint16(ifdOffset, tags.length, true);
  tags.forEach((tag, i) => {
    const at = ifdOffset + 2 + i * 12;
    view.setUint16(at, tag.id, true);
    view.setUint16(at + 2, tag.type, true);
    view.setUint32(at + 4, tag.count, true);
    view.setUint32(at + 8, placed.get(tag) ?? tag.inline ?? 0, true);
  });
  view.setUint32(ifdOffset + 2 + tags.length * 12, 0, true); // no next IFD

  for (const [tag, offset] of placed) bytes.set(tag.payload!, offset);
  return buffer;
}
