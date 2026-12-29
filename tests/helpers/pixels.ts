import sharp from "sharp";

/**
 * Rendered-pixel checks for the map viewport (retro finding #1).
 *
 * Canvas count, deck-tree mounts and layer rows all pass while the layer draws
 * black or nothing — the bug that shipped twice. A screenshot of the map
 * element is the only observation that says "the layer actually painted", so
 * these helpers decode one and measure the layer's footprint.
 */

export interface PixelRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FootprintStats {
  /** Luminance max − min inside the region (0 = a single flat colour). */
  range: number;
  /** Distinct RGB colours inside the region. */
  distinct: number;
  /** Fraction of pixels that changed vs the reference frame (0 when none given). */
  changedFraction: number;
  /** Region actually sampled, in image pixels. */
  sampled: PixelRegion;
}

async function decode(png: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

export async function imageSize(png: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(png).metadata();
  return { width: meta.width ?? 0, height: meta.height ?? 0 };
}

export function clampRegion(region: PixelRegion, width: number, height: number): PixelRegion {
  const x = Math.max(0, Math.min(Math.floor(region.x), width - 1));
  const y = Math.max(0, Math.min(Math.floor(region.y), height - 1));
  const w = Math.max(1, Math.min(Math.floor(region.width), width - x));
  const h = Math.max(1, Math.min(Math.floor(region.height), height - y));
  return { x, y, width: w, height: h };
}

/**
 * Measure the layer's footprint on a map screenshot.
 *
 * `region` is in CSS pixels relative to the map element; `cssWidth`/`cssHeight`
 * are that element's box, so a screenshot taken at a device scale factor still
 * maps to the right pixels. `reference` is the basemap-only frame: the fraction
 * of pixels that differ is what proves the layer drew rather than the basemap.
 */
export async function footprintStats(
  png: Buffer,
  region: PixelRegion,
  cssWidth: number,
  cssHeight: number,
  reference?: Buffer,
): Promise<FootprintStats> {
  const { data, width, height } = await decode(png);
  const sx = width / cssWidth;
  const sy = height / cssHeight;
  const {
    x,
    y,
    width: w,
    height: h,
  } = clampRegion(
    { x: region.x * sx, y: region.y * sy, width: region.width * sx, height: region.height * sy },
    width,
    height,
  );
  const ref = reference ? await decode(reference) : null;
  let min = 255;
  let max = 0;
  const colors = new Set<number>();
  let changed = 0;
  const total = w * h;
  for (let py = y; py < y + h; py++) {
    for (let px = x; px < x + w; px++) {
      const i = (py * width + px) * 3;
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < min) min = lum;
      if (lum > max) max = lum;
      colors.add((r << 16) | (g << 8) | b);
      if (ref && ref.width === width && ref.height === height) {
        const j = (py * width + px) * 3;
        const diff = Math.max(
          Math.abs(r - (ref.data[j] ?? 0)),
          Math.abs(g - (ref.data[j + 1] ?? 0)),
          Math.abs(b - (ref.data[j + 2] ?? 0)),
        );
        if (diff > 25) changed++;
      }
    }
  }
  return {
    range: max - min,
    distinct: colors.size,
    changedFraction: total > 0 ? changed / total : 0,
    sampled: { x, y, width: w, height: h },
  };
}
