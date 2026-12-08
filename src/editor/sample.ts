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
