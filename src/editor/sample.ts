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
export const OPENEO_SCRIPT = `// openEO batch job on CDSE (needs a pasted token).
const { user, backend } = await ctx.openeo.connect();
ctx.log.info(\`connected as \${user} on \${backend}\`);

const job = await ctx.openeo.submit({
  title: "NDVI over the drawn AOI",
  process_graph: {
    load: {
      process_id: "load_collection",
      arguments: {
        id: "SENTINEL2_L2A",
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

/** The search the app runs itself when a bbox is drawn, so results show up
 *  without the user pressing Run (tests/star-chain.spec.ts stage 1). */
export const SEARCH_SCRIPT = `const scenes = await ctx.stac.search({
  bbox: AOI,
  datetime: "2024-01-01/2024-12-31",
  limit: 8,
  query: { "eo:cloud_cover": { lt: 60 } },
});
ctx.log.info(\`\${scenes.items.length} scene(s)\`);
`;

/** Prepended to every run: the shell's per-run inputs (M1 bridge — M2 folds
 *  these into ctx state as ctx.state/ctx.selection). */
export function runPrelude(
  bbox: readonly [number, number, number, number] | null,
  selectedItemId: string | null,
): string {
  return `const AOI = ${JSON.stringify(bbox ?? [0, 0, 0, 0])};\nconst SELECTED_ITEM_ID = ${JSON.stringify(selectedItemId)};\n`;
}
