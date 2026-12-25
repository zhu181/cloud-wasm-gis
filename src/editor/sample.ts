// The script the editor opens with (M1 star chain, docs/acceptance.md §2):
// search → windowed COG reads (red/nir) → NDVI in JS → ctx.map.addLayer.
//
// `AOI` and `SELECTED_ITEM_ID` are injected by the app around whatever the
// editor holds (see runPrelude below) — they are the drawn bbox and the
// clicked search result. Declared for the editor in editor/ctx.d.ts.

export const SAMPLE_SCRIPT = `// Sentinel-2 → COG windows → NDVI → layer.
// AOI is the box you drew; SELECTED_ITEM_ID is the scene you clicked.
const scenes = await ctx.stac.search({
  bbox: AOI,
  datetime: "2024-01-01/2024-12-31",
  limit: 8,
  query: { "eo:cloud_cover": { lt: 60 } },
});
const scene = scenes.items.find((item) => item.id === SELECTED_ITEM_ID) ?? scenes.items[0];
if (!scene) throw new Error("no Sentinel-2 scene covers this AOI");

ctx.log.info(\`reading \${scene.id}\`);
const size = 512;
const red = await ctx.raster.window(scene, { asset: "red", bbox: AOI, size });
const nir = await ctx.raster.window(scene, { asset: "nir", bbox: AOI, size });

const ndvi = new Float64Array(red.values.length);
for (let i = 0; i < ndvi.length; i++) {
  const r = red.values[i];
  const n = nir.values[i];
  ndvi[i] = Number.isNaN(r) || Number.isNaN(n) || n + r === 0 ? Number.NaN : (n - r) / (n + r);
}

const layerId = await ctx.map.addLayer(
  "NDVI",
  { values: ndvi, width: red.width, height: red.height },
  { bbox: red.bbox, palette: "ndvi" },
);
ctx.log.info(\`NDVI \${red.width}×\${red.height} → \${layerId}\`);
return scene;
`;

/** M3 sample: an openEO NDVI job over the drawn AOI on CDSE. Paste a token in
 *  the login panel first; the batch job runs server-side and the result item's
 *  assets are presigned URLs. */
export function openEOScript(collection = "SENTINEL2_L2A"): string {
  return `// openEO batch job on CDSE (needs a pasted token).
const { user, backend } = await ctx.openeo.connect();
ctx.log.info(\`connected as \${user} on \${backend}\`);

const job = await ctx.openeo.submit({
  title: "NDVI over the drawn AOI",
  process_graph: {
    load: {
      process_id: "load_collection",
      arguments: {
        id: ${JSON.stringify(collection)},
        spatial_extent: { west: AOI[0], south: AOI[1], east: AOI[2], north: AOI[3] },
        temporal_extent: ["2025-06-01", "2025-06-15"],
        bands: ["B04", "B08"],
      },
    },
    ndvi: {
      process_id: "ndvi",
      arguments: { data: { from_node: "load" }, red: "B04", nir: "B08" },
    },
    save: {
      process_id: "save_result",
      arguments: { data: { from_node: "ndvi" }, format: "GTiff" },
      result: true,
    },
  },
});
ctx.log.info(\`job \${job.id}: \${await job.status()}\`);

let status = await job.status();
while (status === "queued" || status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 5000));
  ctx.checkCancel();
  status = await job.status();
  ctx.log.info(\`job \${job.id}: \${status}\`);
}
if (status !== "finished") {
  ctx.log.error((await job.logs()).slice(-5).join("\\n"));
  throw new Error(\`job \${job.id} ended \${status}\`);
}

const result = await job.result();
const asset = Object.keys(result.assets)[0];
ctx.log.info(\`result: \${asset}\`);

// Result assets are presigned S3 URLs: a Range request is refused by CORS
// (research/cdse-result-bytes.md), so read the file whole and window the bytes.
// A GTiff result is not a COG, which is why this goes values -> PNG layer.
const raw = await ctx.raster.load(result, { asset });
const win = await ctx.raster.window(raw, { bbox: AOI, size: 512 });
await ctx.map.addLayer(
  \`openEO NDVI \${asset}\`,
  { values: win.values, width: win.width, height: win.height },
  { bbox: win.bbox, palette: "ndvi" },
);
return result;
`;
}

export const OPENEO_SCRIPT = openEOScript();

/**
 * Re-attach to a job the page already submitted (ADR-0015).
 *
 * The script is deliberately the tail of `openEOScript` and not the whole
 * thing: `submit()` is what costs money, so a resume never mints a second
 * job — it locks onto the id and walks the same status → logs → result →
 * layer path. The window is clipped to the result's own bbox, because the AOI
 * may have moved since the job was submitted.
 *
 * `AOI` comes from the run prelude as usual; when the map has no box, the
 * result's bbox is used whole.
 */
export function resumeScript(job: {
  readonly id: string;
  readonly title: string;
  readonly submittedAt: string;
}): string {
  return `// Resuming job ${job.id} — "${job.title}", submitted ${job.submittedAt}.
// No submit(): this re-attaches to work already running on the server.
const job = ctx.openeo.job(${JSON.stringify(job.id)});
ctx.log.info(\`job \${job.id}: \${await job.status()}\`);

let status = await job.status();
while (status === "queued" || status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 5000));
  ctx.checkCancel();
  status = await job.status();
  ctx.log.info(\`job \${job.id}: \${status}\`);
}
if (status !== "finished") {
  ctx.log.error((await job.logs()).slice(-5).join("\\n"));
  throw new Error(\`job \${job.id} ended \${status}\`);
}

const result = await job.result();
const asset = Object.keys(result.assets)[0];
ctx.log.info(\`result: \${asset}\`);

// Window the result at the drawn AOI, clipped to the result's own extent.
const [w, s, e, n] = AOI;
const bbox =
  w === 0 && s === 0 && e === 0 && n === 0
    ? result.bbox
    : [Math.max(w, result.bbox[0]), Math.max(s, result.bbox[1]), Math.min(e, result.bbox[2]), Math.min(n, result.bbox[3])];

const raw = await ctx.raster.load(result, { asset });
const win = await ctx.raster.window(raw, { bbox, size: 512 });
await ctx.map.addLayer(
  \`resumed: ${job.title.replace(/["\\`$]/g, "")}\`,
  { values: win.values, width: win.width, height: win.height },
  { bbox: win.bbox, palette: "ndvi" },
);
return result;
`;
}

/** What the Explorer form collects; also the default the app searches with
 *  when a bbox is drawn, so results appear without pressing Run. */
/** Sort orders v1 offers (#74). Cloud cover is the default: the clearest scene
 *  is the one worth adding. */
export type SceneSort = "cloud" | "date-desc" | "date-asc";

export const SCENE_SORTS: { id: SceneSort; label: string }[] = [
  { id: "cloud", label: "Least cloud" },
  { id: "date-desc", label: "Newest first" },
  { id: "date-asc", label: "Oldest first" },
];

export interface SearchParams {
  /** Catalogue collection id. Undefined means "the worker's default", and the
   *  generated script omits `collections` entirely rather than guessing. */
  collection?: string;
  /** Catalogue sort; undefined means "whatever the server sends". */
  sort?: SceneSort;
  /** STAC datetime interval, "start/end" (either side may be open). */
  datetime: string;
  /** Inclusive upper bound on `eo:cloud_cover`, percent. */
  maxCloud: number;
  /** How many items to ask for. The scene list shows them all. */
  limit: number;
}

export const DEFAULT_SEARCH: SearchParams = {
  datetime: "2024-01-01/2024-12-31",
  maxCloud: 60,
  limit: 8,
  sort: "cloud",
};

/** The catalogue-side sort of `SceneSort`, as `ctx.stac.search` takes it: an
 *  array of `{ field, direction }` (docs/ctx-api.md §2, STAC sortby). */
export function sortBy(sort: SceneSort): { field: string; direction: "asc" | "desc" }[] {
  switch (sort) {
    case "date-desc":
      return [{ field: "datetime", direction: "desc" }];
    case "date-asc":
      return [{ field: "datetime", direction: "asc" }];
    default:
      return [{ field: "properties.eo:cloud_cover", direction: "asc" }];
  }
}

/** The script the Explorer runs. The params are spliced in as literals so the
 *  code in the console is the code that ran — nothing hidden in a prelude. */
export function searchScript(params: SearchParams, cursor?: string): string {
  const collections =
    params.collection === undefined
      ? ""
      : `  collections: [${JSON.stringify(params.collection)}],\n`;
  const sort =
    params.sort === undefined ? "" : `  sortby: ${JSON.stringify(sortBy(params.sort))},\n`;
  return `const scenes = await ctx.stac.search({
  bbox: AOI,
${collections}  datetime: ${JSON.stringify(params.datetime)},
  limit: ${JSON.stringify(params.limit)},
${sort}  query: { "eo:cloud_cover": { lt: ${JSON.stringify(params.maxCloud)} } },
${cursor === undefined ? "" : `  cursor: ${JSON.stringify(cursor)},\n`}});
ctx.log.info(\`\${scenes.items.length} scene(s)\`);
`;
}

/** The search the app runs itself when a bbox is drawn (tests/star-chain.spec.ts
 *  stage 1) — the defaults, until the user edits the Explorer form. */
export const SEARCH_SCRIPT = searchScript(DEFAULT_SEARCH);

/** Prepended to every run: the shell's per-run inputs (M1 bridge — M2 folds
 *  these into ctx state as ctx.state/ctx.selection). */
export function runPrelude(
  bbox: readonly [number, number, number, number] | null,
  selectedItemId: string | null,
): string {
  return `const AOI = ${JSON.stringify(bbox ?? [0, 0, 0, 0])};\nconst SELECTED_ITEM_ID = ${JSON.stringify(selectedItemId)};\n`;
}
