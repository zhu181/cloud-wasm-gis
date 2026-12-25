// ctx.stac — catalogue access (docs/ctx-api.md §2) against the Earth Search
// v1 STAC API (https://earth-search.aws.element84.com/v1), the runtime
// catalogue the spike proved CORS-open and key-free
// (research/cog-bytes-to-layer.md).
//
// Deviation note: docs/ctx-api.md pins the default collection
// "sentinel-2-c1-l2a", which is the CDSE-flavoured id. The runtime default
// here is Earth Search's "sentinel-2-l2a" — same L2A content, the id this
// catalogue actually serves (the spike-proven path).

import type { LogApi, StacApi } from "../../editor/ctx.d.ts";
import type { BBox, ItemCollection, StacItem } from "../protocol.ts";
import { invalidInput, networkError, notFound, toCtxError } from "./errors.ts";

export const EARTH_SEARCH_V1 = "https://earth-search.aws.element84.com/v1";

/** Default collection for search() — see the deviation note at the top. */
export const DEFAULT_COLLECTION = "sentinel-2-l2a";

const SEARCH_LIMIT_DEFAULT = 20;
const SEARCH_LIMIT_MAX = 100;

export interface StacRuntime {
  checkCancel(): void;
  log: LogApi;
  signal: AbortSignal;
}

export function validateBBox(bbox: BBox, what = "bbox"): void {
  if (
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    bbox.some((v) => typeof v !== "number" || !Number.isFinite(v))
  ) {
    throw invalidInput(`${what} must be [west, south, east, north] in WGS84 degrees`);
  }
  const [west, south, east, north] = bbox;
  if (west > east || south > north) {
    throw invalidInput(`${what} is inverted: west<=east and south<=north required`);
  }
}

/** ADR-0005 normalisation: any catalogue feature → a StacItem with provenance. */
const asString = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : "";

export function normalizeStacItem(feature: Record<string, unknown>): StacItem {
  const props = (feature.properties ?? {}) as Record<string, unknown>;
  const assetsRaw = (feature.assets ?? {}) as Record<
    string,
    { href?: string; type?: string; roles?: string[] }
  >;
  const assets: StacItem["assets"] = {};
  for (const [key, asset] of Object.entries(assetsRaw)) {
    if (asset && typeof asset.href === "string") {
      assets[key] = {
        href: asset.href,
        ...(asset.type !== undefined ? { type: asset.type } : {}),
        ...(asset.roles !== undefined ? { roles: asset.roles } : {}),
      };
    }
  }
  const rawBbox = feature.bbox as unknown;
  const bbox: BBox =
    Array.isArray(rawBbox) &&
    rawBbox.length === 4 &&
    rawBbox.every((v) => typeof v === "number" && Number.isFinite(v))
      ? [rawBbox[0] as number, rawBbox[1] as number, rawBbox[2] as number, rawBbox[3] as number]
      : [0, 0, 0, 0];
  return {
    type: "Feature",
    id: asString(feature.id),
    collection: asString(feature.collection),
    bbox,
    geometry: (feature.geometry as StacItem["geometry"]) ?? null,
    properties: {
      ...props,
      datetime: typeof props.datetime === "string" ? props.datetime : "",
      processed_by: "stac",
    },
    assets,
  };
}

/** The href a raster read should use, or NOT_FOUND. Earth Search v1 assets
 *  are public — no signing step needed; a signing catalogue (Planetary
 *  Computer SAS, CDSE) plugs in behind this seam (docs/ctx-api.md §2). */
export function resolveAssetHref(item: StacItem, key: string): string {
  const href = item.assets?.[key]?.href;
  if (!href) throw notFound(`asset "${key}" not found on item ${item.id}`);
  // #73: a scheme the page cannot fetch is an actionable answer, not a
  // transport failure buried in a NETWORK error.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href.trim())?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") {
    throw invalidInput(
      `asset "${key}" of ${item.id} uses the ${scheme}:// scheme, which the browser cannot read`,
      `the item still lists; pick a COG/GeoTIFF asset served over https${scheme === "s3" ? " — or reach it through the optional backend" : ""}`,
    );
  }
  return href;
}

const RASTER_EXTENSION = /\.(tif|tiff)(\?|#|$)/i;

/** "visual" | first raster (COG) asset — the docs/ctx-api.md §3 default. */
export function defaultRasterAsset(item: StacItem): string | undefined {
  const assets = item.assets ?? {};
  if (assets.visual) return "visual";
  for (const [key, asset] of Object.entries(assets)) {
    const href = asset?.href ?? "";
    if (RASTER_EXTENSION.test(href) || (asset?.type ?? "").includes("geotiff")) return key;
  }
  return undefined;
}

/** Why an href cannot be fetched from a page (or null when it can) — #73: an
 *  item whose asset is unreadable stays in the results, marked, never
 *  silently dropped. Two ways to be unreadable without a request: a scheme
 *  the browser cannot read (`s3://`, `gs://`) and a format this v1 does not
 *  promise. Non-CORS HTTPS is the third, and it cannot be known before a
 *  request, so it surfaces as a NETWORK error on the read itself
 *  (raster-network.test.ts pins that message). */
export function unreadableReason(href: string, type?: string): string | null {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href.trim())?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") {
    return `uses the ${scheme}:// scheme, which the browser cannot read`;
  }
  const isRaster = RASTER_EXTENSION.test(href) || (type ?? "").includes("geotiff");
  if (!isRaster) return "is not a COG/GeoTIFF, the only raster format v1 reads";
  return null;
}

/** Whether this item can become a layer in the browser, and why not (#73).
 *  Reaching past COG/GeoTIFF (vectors, Zarr, PMTiles, FlatGeobuf, 3D) is an
 *  extension point, not a failure — the item still lists, it just says so. */
export function layerReachability(
  item: StacItem,
): { readable: true } | { readable: false; reason: string } {
  const key = defaultRasterAsset(item);
  if (key === undefined) {
    return {
      readable: false,
      reason: "has no COG/GeoTIFF asset — only rasters can become layers in v1",
    };
  }
  const asset = item.assets[key]!;
  const reason = unreadableReason(asset.href, asset.type);
  return reason === null ? { readable: true } : { readable: false, reason };
}

/** STAC datetime stays lenient in the contract (docs/ctx-api.md §2 accepts an
 *  instant or a range); the Earth Search server speaks strict RFC3339, so a
 *  bare `YYYY-MM-DD` (or a range of them) is widened to instants. */
export function normalizeDatetime(value: string): string {
  const widen = (part: string): string => {
    const trimmed = part.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00Z`;
    return trimmed;
  };
  const [open, close] = value.split("/");
  if (close === undefined) return widen(open ?? value);
  const from = widen(open ?? "");
  const to = /^\d{4}-\d{2}-\d{2}$/.test(close.trim()) ? `${close.trim()}T23:59:59Z` : close.trim();
  return `${from}/${to}`;
}

export function createStacApi(rt: StacRuntime): StacApi {
  return {
    async search(q) {
      rt.checkCancel();
      validateBBox(q.bbox);
      if (
        q.limit !== undefined &&
        (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > SEARCH_LIMIT_MAX)
      ) {
        throw invalidInput(`limit must be an integer in 1..${SEARCH_LIMIT_MAX}`);
      }
      const body: Record<string, unknown> = {
        bbox: q.bbox,
        limit: q.limit ?? SEARCH_LIMIT_DEFAULT,
        collections: q.collections ?? [DEFAULT_COLLECTION],
      };
      if (q.datetime !== undefined) body.datetime = normalizeDatetime(q.datetime);
      if (q.query !== undefined) body.query = q.query;
      if (q.sortby !== undefined) {
        // #74: ordering is the catalogue's job, so the panel shows the same
        // order the script asked for instead of re-sorting client-side.
        body.sortby = q.sortby.map(({ field, direction }) => ({ field, direction }));
      }
      if (q.cursor !== undefined) {
        // Opaque cursor: a JSON body-merge cursor from a previous page, or a
        // plain stac-server page token as a fallback.
        try {
          Object.assign(body, JSON.parse(q.cursor) as Record<string, unknown>);
        } catch {
          body.token = q.cursor;
        }
      }
      const res = await fetch(`${EARTH_SEARCH_V1}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: rt.signal,
      }).catch((e: unknown) => {
        throw toCtxError(e, "NETWORK");
      });
      rt.checkCancel();
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw networkError(
          `earth-search /search failed: HTTP ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 300)}` : ""}`,
          "check bbox, datetime (RFC3339), collections and query field names",
        );
      }
      const payload = (await res.json().catch(() => {
        throw networkError("earth-search /search returned a non-JSON body");
      })) as {
        features?: Record<string, unknown>[];
        context?: { matched?: number };
        links?: { rel?: string; body?: Record<string, unknown>; href?: string }[];
      };
      const items = (payload.features ?? []).map(normalizeStacItem);
      const nextLink = payload.links?.find((l) => l.rel === "next");
      let next: string | undefined;
      if (nextLink?.body) {
        next = JSON.stringify(nextLink.body);
      } else if (nextLink?.href) {
        try {
          next = new URL(nextLink.href).searchParams.get("token") ?? undefined;
        } catch {
          // unparsable next link — no cursor offered
        }
      }
      const result: ItemCollection = {
        type: "FeatureCollection",
        items,
        matched: payload.context?.matched ?? items.length,
        ...(next !== undefined ? { next } : {}),
      };
      // #73: an unreadable asset is never silent — the item lists with the
      // reason, so the results panel disables add-as-layer instead of failing
      // on click. `unreadable` counts them for the panel's summary line.
      const unreadable = items.filter((item) => !layerReachability(item).readable).length;
      // Results panel bridge (M1): the shell renders stac-result rows from
      // this log entry, so a script's search is visible without any protocol
      // change. A dedicated `results` message is the M2 shape.
      rt.log.info(`${items.length} of ${result.matched} scene(s) match`, {
        kind: "stac-items",
        items,
        matched: result.matched,
        unreadable,
        ...(result.next === undefined ? {} : { next: result.next }),
      });
      return result;
    },
  };
}
