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
  return href;
}

/** "visual" | first raster (COG) asset — the docs/ctx-api.md §3 default. */
export function defaultRasterAsset(item: StacItem): string | undefined {
  const assets = item.assets ?? {};
  if (assets.visual) return "visual";
  for (const [key, asset] of Object.entries(assets)) {
    const href = asset?.href ?? "";
    if (/\.(tif|tiff)(\?|#|$)/i.test(href) || (asset?.type ?? "").includes("geotiff")) return key;
  }
  return undefined;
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
      if (q.datetime !== undefined) body.datetime = q.datetime;
      if (q.query !== undefined) body.query = q.query;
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
      if (!res.ok)
        throw networkError(`earth-search /search failed: HTTP ${res.status} ${res.statusText}`);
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
      return result;
    },
  };
}
