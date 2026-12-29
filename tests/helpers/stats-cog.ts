// A 16x16 u8 tiled GeoTIFF that may carry GDALMetadata band statistics — the
// one thing `ctx.raster.writeCOG` cannot emit, and what acceptance criterion
// #94a needs: with no explicit min/max, the pipeline must stretch from the
// stored stats instead of painting identity.
//
// Layout mirrors tests/helpers/masked-cog.ts: little-endian classic TIFF,
// uncompressed, one 16x16 tile, EPSG:4326. Column c carries
// STATS_COG.columns[c % 4] in every row (1, 4, 7, 10), so the four
// texel-centre samples land on distinct grays once stretched 1..10.

export const STATS_COG = {
  size: 16,
  /** Pixel size in degrees and the top-left corner. */
  scale: [0.1, 0.1],
  origin: [10, 11.6],
  /** Envelope of the whole image: [10, 10, 11.6, 11.6]. */
  bbox: [10, 10, 11.6, 11.6] as const,
  /** The value each column carries (c % 4). */
  columns: [1, 4, 7, 10] as const,
  /** The stored statistics (band 1): min 1, max 10. */
  min: 1,
  max: 10,
};

const TYPE_ASCII = 2;
const TYPE_LONG = 4;
const TYPE_DOUBLE = 12;
const TYPE_SHORT = 3;

interface Tag {
  id: number;
  type: number;
  count: number;
  inline?: number;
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
  values.forEach((value, i) => view.setUint16(i * 2, value, true));
  return out;
};

const doubles = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => view.setFloat64(i * 8, value, true));
  return out;
};

/** Builds the stats GeoTIFF bytes. `stats: false` leaves the GDALMetadata
 *  tag out, so the file has no stored statistics and must render identity. */
export function buildStatsCogTiff(opts: { stats?: boolean } = {}): ArrayBuffer {
  const { size, scale, origin, columns, min, max } = STATS_COG;
  const withStats = opts.stats !== false;
  const tileBytes = size * size;
  const data = new Uint8Array(tileBytes);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) data[row * size + col] = columns[col % 4]!;
  }

  const tags: Tag[] = [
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

  if (withStats) {
    // The GDALMetadata TIFF tag (42112), ASCII XML: what GDAL writes for
    // `gdalinfo -stats` and what @developmentseed/geotiff's parseGDALMetadata
    // reads into `storedStats` (band index 1 is `sample="0"`).
    const xml =
      `<GDALMetadata>` +
      `<Item name="STATISTICS_MINIMUM" sample="0">${min}</Item>` +
      `<Item name="STATISTICS_MAXIMUM" sample="0">${max}</Item>` +
      `</GDALMetadata>`;
    tags.push({
      id: 42112,
      type: TYPE_ASCII,
      count: xml.length + 1,
      payload: ascii(xml),
    });
  }

  tags.sort((a, b) => a.id - b.id);

  const ifdOffset = 8;
  const ifdSize = 2 + 12 * tags.length + 4;
  let cursor = ifdOffset + ifdSize;
  const placed = new Map<Tag, number>();
  for (const tag of tags) {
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
  view.setUint32(4, ifdOffset, true);

  view.setUint16(ifdOffset, tags.length, true);
  tags.forEach((tag, i) => {
    const at = ifdOffset + 2 + i * 12;
    view.setUint16(at, tag.id, true);
    view.setUint16(at + 2, tag.type, true);
    view.setUint32(at + 4, tag.count, true);
    view.setUint32(at + 8, placed.get(tag) ?? tag.inline ?? 0, true);
  });
  view.setUint32(ifdOffset + 2 + tags.length * 12, 0, true);

  for (const [tag, offset] of placed) bytes.set(tag.payload!, offset);
  return buffer;
}
