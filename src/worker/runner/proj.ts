// CRS plumbing for ctx.raster (docs/ctx-api.md §0/§3): coordinates in and out
// of the contract are WGS84 degrees; the COGs are usually UTM.
// @developmentseed/proj resolves EPSG codes offline (4326/4269/3857 and the
// UTM zones ship with proj4; others fetch epsg.io once).

import { epsgResolver, projectionFunctions, transformBounds } from "@developmentseed/proj";
import type { BBox } from "../protocol.ts";

export interface CrsInfo {
  epsg: number | undefined;
  projectTo4326: (x: number, y: number) => [number, number];
  projectFrom4326: (x: number, y: number) => [number, number];
  /** True only for plain geographic degrees (EPSG:4326) in v1. */
  isGeographic: boolean;
}

/** crs as a COG carries it: a number (EPSG) | PROJJSON object | WKT string
 *  (WKT unsupported in v1). */
export type CrsInput = number | string | { id?: { code?: unknown } } | undefined;

export async function loadCrs(crs: CrsInput): Promise<CrsInfo | null> {
  if (crs === undefined || typeof crs === "string") return null;
  try {
    let epsg: number | undefined;
    if (typeof crs === "number") {
      epsg = crs;
    } else {
      const code = crs.id?.code;
      if (typeof code !== "number") return null;
      epsg = code;
    }
    const def = await epsgResolver(epsg);
    const fns = projectionFunctions(def);
    return {
      epsg,
      projectTo4326: fns.projectTo4326,
      projectFrom4326: fns.projectFrom4326,
      isGeographic: epsg === 4326,
    };
  } catch {
    return null; // unknown CRS — callers decide whether that is fatal
  }
}

/** WGS84 bbox → axis-aligned bbox in the raster CRS, densified along the
 *  edges (transformBounds) so UTM skew at the corners is accounted for. */
export function bboxToCrsEnvelope(
  bbox: BBox,
  projectFrom4326: (x: number, y: number) => [number, number],
): [number, number, number, number] {
  return transformBounds(projectFrom4326, bbox[0], bbox[1], bbox[2], bbox[3], { densifyPts: 8 });
}
