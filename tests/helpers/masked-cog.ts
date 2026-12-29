// A 16x16 u8 tiled GeoTIFF with a GDAL mask IFD — the one thing
// `ctx.raster.writeCOG` cannot emit (no mask-IFD option) and what acceptance
// criterion #93c needs: mask-0 pixels must paint transparent, not black.
//
// Layout mirrors tests/helpers/plain-geotiff.ts: little-endian classic TIFF,
// uncompressed, one 16x16 tile per IFD, EPSG:4326. IFD 0 is the data image
// (all pixels 255); IFD 1 is its mask (SubFileType Mask + Photometric Mask,
// 8-bit samples: 0 = invalid, 255 = valid). The geotiff library classifies a
// non-first IFD as a mask exactly when SubFileType has the Mask bit AND
// PhotometricInterpretation is Mask.

export const MASKED_COG = {
  size: 16,
  /** Pixel size in degrees and the top-left corner. */
  scale: [0.1, 0.1],
  origin: [10, 11.6],
  /** Envelope of the whole image: [10, 10, 11.6, 11.6]. */
  bbox: [10, 10, 11.6, 11.6] as const,
};

const TYPE_LONG = 4;
const TYPE_DOUBLE = 12;
const TYPE_SHORT = 3;

interface Tag {
  id: number;
  type: number;
  count: number;
  /** Short payload rendered inline in the value slot. */
  inline?: number;
  /** Larger payload, placed after the IFDs and pointed at by offset. */
  payload?: Uint8Array;
}

const shorts = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => view.setUint16(i * 2, value, true));
  return out;
};

const doubles = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => view.setFloat64(i * 8, value, true));
  return out;
};

/** Builds the masked GeoTIFF bytes: column 0 of the image is mask-invalid,
 *  every other pixel is valid with value 255. */
export function buildMaskedCogTiff(): ArrayBuffer {
  const { size, scale, origin } = MASKED_COG;
  const tileBytes = size * size;
  // Data: every pixel 255 (row-major, north-up — uniform, so orientation
  // cannot matter). Mask: column 0 invalid (0), the rest valid (255).
  const data = new Uint8Array(tileBytes).fill(255);
  const mask = new Uint8Array(tileBytes).fill(255);
  for (let row = 0; row < size; row++) mask[row * size] = 0;

  const dataIfd: Tag[] = [
    { id: 256, type: TYPE_LONG, count: 1, inline: size }, // ImageWidth
    { id: 257, type: TYPE_LONG, count: 1, inline: size }, // ImageLength
    { id: 258, type: TYPE_SHORT, count: 1, inline: 8 }, // BitsPerSample
    { id: 259, type: TYPE_SHORT, count: 1, inline: 1 }, // uncompressed
    { id: 262, type: TYPE_SHORT, count: 1, inline: 1 }, // MinIsBlack
    { id: 277, type: TYPE_SHORT, count: 1, inline: 1 }, // SamplesPerPixel
    { id: 284, type: TYPE_SHORT, count: 1, inline: 1 }, // chunky
    { id: 322, type: TYPE_SHORT, count: 1, inline: size }, // TileWidth
    { id: 323, type: TYPE_SHORT, count: 1, inline: size }, // TileLength
    { id: 324, type: TYPE_LONG, count: 1, payload: data }, // TileOffsets
    { id: 325, type: TYPE_LONG, count: 1, inline: tileBytes }, // TileByteCounts
    { id: 339, type: TYPE_SHORT, count: 1, inline: 1 }, // SampleFormat: uint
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
  ];

  const maskIfd: Tag[] = [
    { id: 254, type: TYPE_LONG, count: 1, inline: 4 }, // SubFileType: Mask
    { id: 256, type: TYPE_LONG, count: 1, inline: size },
    { id: 257, type: TYPE_LONG, count: 1, inline: size },
    { id: 258, type: TYPE_SHORT, count: 1, inline: 8 },
    { id: 259, type: TYPE_SHORT, count: 1, inline: 1 },
    { id: 262, type: TYPE_SHORT, count: 1, inline: 4 }, // Photometric: Mask
    { id: 277, type: TYPE_SHORT, count: 1, inline: 1 },
    { id: 284, type: TYPE_SHORT, count: 1, inline: 1 },
    { id: 322, type: TYPE_SHORT, count: 1, inline: size },
    { id: 323, type: TYPE_SHORT, count: 1, inline: size },
    { id: 324, type: TYPE_LONG, count: 1, payload: mask },
    { id: 325, type: TYPE_LONG, count: 1, inline: tileBytes },
  ];

  dataIfd.sort((a, b) => a.id - b.id);
  maskIfd.sort((a, b) => a.id - b.id);

  const ifd0Offset = 8;
  const ifd0Size = 2 + 12 * dataIfd.length + 4;
  const ifd1Offset = ifd0Offset + ifd0Size;
  const ifd1Size = 2 + 12 * maskIfd.length + 4;

  // First pass places every payload, second pass writes it.
  let cursor = ifd1Offset + ifd1Size;
  const placed = new Map<Tag, number>();
  for (const tag of [...dataIfd, ...maskIfd]) {
    if (!tag.payload) continue;
    cursor = (cursor + 7) & ~7;
    placed.set(tag, cursor);
    cursor += tag.payload.length;
  }

  const buffer = new ArrayBuffer(cursor);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  bytes[0] = 0x49; // "II": little endian
  bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, ifd0Offset, true);

  const writeIfd = (tags: Tag[], offset: number, next: number) => {
    view.setUint16(offset, tags.length, true);
    tags.forEach((tag, i) => {
      const at = offset + 2 + i * 12;
      view.setUint16(at, tag.id, true);
      view.setUint16(at + 2, tag.type, true);
      view.setUint32(at + 4, tag.count, true);
      view.setUint32(at + 8, placed.get(tag) ?? tag.inline ?? 0, true);
    });
    view.setUint32(offset + 2 + tags.length * 12, next, true);
  };
  writeIfd(dataIfd, ifd0Offset, ifd1Offset);
  writeIfd(maskIfd, ifd1Offset, 0); // no IFD after the mask

  for (const [tag, offset] of placed) bytes.set(tag.payload!, offset);
  return buffer;
}
