// Catalogues the Explorer can browse, fetched straight from the page.
//
// Both endpoints answer `Access-Control-Allow-Origin: *` for a plain GET (checked
// 2026-12-10), so the shell can read a collection list without the worker and
// without the optional thin backend. Only the *listing* is fetched here: items
// still come from `ctx.stac.search` inside a run, so a catalogue read can never
// silently diverge from what a script sees.

export type CatalogueSource = "stac" | "openeo";

export interface CollectionSummary {
  id: string;
  title: string;
  description: string;
}

/** Earth Search v1 — the same catalogue `ctx.stac` searches. */
export const EARTH_SEARCH_COLLECTIONS = "https://earth-search.aws.element84.com/v1/collections";
/** CDSE openEO — the catalogue behind `ctx.openeo`. */
export const OPENEO_COLLECTIONS = "https://openeo.dataspace.copernicus.eu/openeo/1.2/collections";

export function collectionsUrl(source: CatalogueSource): string {
  return source === "stac" ? EARTH_SEARCH_COLLECTIONS : OPENEO_COLLECTIONS;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Both catalogues answer `{ collections: [{ id, title?, description? }] }`. */
export function parseCollections(payload: unknown): CollectionSummary[] {
  const collections = (payload as { collections?: unknown })?.collections;
  if (!Array.isArray(collections)) return [];
  const seen = new Set<string>();
  const out: CollectionSummary[] = [];
  for (const entry of collections) {
    const record = entry as { id?: unknown; title?: unknown; description?: unknown };
    const id = asText(record?.id).trim();
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: asText(record?.title).trim() || id,
      description: asText(record?.description).trim(),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchCollections(
  source: CatalogueSource,
  signal?: AbortSignal,
): Promise<CollectionSummary[]> {
  const res = await fetch(collectionsUrl(source), {
    headers: { accept: "application/json" },
    signal,
  });
  if (!res.ok) {
    throw new Error(`${source} collections: HTTP ${res.status} ${res.statusText}`);
  }
  return parseCollections(await res.json());
}

/** Case-insensitive match on id, title or description. An empty needle keeps
 *  everything, so the list is never mysteriously blank. */
export function filterCollections(
  collections: readonly CollectionSummary[],
  needle: string,
): CollectionSummary[] {
  const query = needle.trim().toLowerCase();
  if (query === "") return [...collections];
  return collections.filter(
    (collection) =>
      collection.id.toLowerCase().includes(query) ||
      collection.title.toLowerCase().includes(query) ||
      collection.description.toLowerCase().includes(query),
  );
}
