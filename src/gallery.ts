/**
 * The in-app example gallery (#83).
 *
 * Four scripts, shipped as `.cwgp` project files (`public/examples/`) rather
 * than as copy-paste snippets: opening one is the same code path as importing
 * a file — parse the zip, apply the snapshot, restore the layers — so the
 * gallery cannot drift from the project format, and a broken example fails
 * the same way a user's broken file does.
 *
 * The files are generated from the sources below by
 * `scripts/generate-examples.mjs` (run by `prebuild`/`pretest`), which uses the
 * real `buildSnapshot`/`writeProjectFile` — the same writer the Export button
 * uses. Editing an example means editing this file, never the zip.
 *
 * Why these four (#83's decision): they are the four things the app can do
 * that a GIS notebook cannot — the star chain (COG windows in the tab), the
 * kernel's raster math, a batch job that outlives the tab, and a plugin the
 * user builds. Each one runs with no account except the openEO pair, which
 * says so in its first line.
 */

export interface GalleryExample {
  /** Stable id: the file name, and the Playwright test id suffix. */
  readonly id: string;
  readonly title: string;
  /** One sentence for the list row: what it demonstrates, not what it is. */
  readonly summary: string;
  /** "no account" or "needs a pasted CDSE token". */
  readonly account: "none" | "cdse";
  /** The script the example opens with. */
  readonly script: string;
  /** Basemap the project opens on (src/map/basemaps.ts ids). */
  readonly basemap: "amap" | "esri" | "eox" | "osm";
  /** True when the example expects a drawn AOI (the gallery says so). */
  readonly drawsAoi: boolean;
}

const STAR_CHAIN = `// 1 — COG windows → NDVI → layer. No account, no key.
// Draw a box on the map first: AOI is that box.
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

const KERNEL_MATH = `// 2 — the kernel's raster math, on the same windows.
// Draw a box, then: the five curated tools run inside the worker, in wasm.
const tools = await ctx.run.listTools();
ctx.log.info("tools: " + tools.map((tool) => tool.id).join(", "));

const scenes = await ctx.stac.search({
  bbox: AOI,
  datetime: "2024-06-01/2024-09-30",
  limit: 4,
  query: { "eo:cloud_cover": { lt: 30 } },
});
const scene = scenes.items.find((item) => item.id === SELECTED_ITEM_ID) ?? scenes.items[0];
if (!scene) throw new Error("no Sentinel-2 scene covers this AOI");

// The calculator takes COG bytes, so each window is re-encoded as one.
const red = await ctx.raster.window(scene, { asset: "red", bbox: AOI, size: 512 });
const nir = await ctx.raster.window(scene, { asset: "nir", bbox: AOI, size: 512 });
// writeCOG takes the window's fields (it encodes exactly what it is given).
const redCog = await ctx.raster.writeCOG({ ...red, epsg: red.epsg ?? 4326 });
const nirCog = await ctx.raster.writeCOG({ ...nir, epsg: nir.epsg ?? 4326 });

// raster_calculator: band math where 'red'/'nir' are the inputs' keys.
// The kernel's expression grammar wants each band quoted ('nir', not nir).
const result = await ctx.run.rasterCalculator({
  expression: "('nir' - 'red') / ('nir' + 'red')",
  inputs: { red: redCog, nir: nirCog },
  output: "ndvi-kernel.tif",
});
ctx.log.info(\`calculator: \${result.bytes} bytes of COG\`);

// The calculator hands back a COG (f64, lossless) — read it back through the
// raster handle so the layer is drawn the same way any other window is. The
// custom COG render pipeline (docs/adr/0021) draws every sample format, so the
// raw f64 COG could go straight to addLayer too; the handle is what gives the
// kernel's own stats for the log.
const handle = await ctx.raster.open(result.data);
const ndvi = ctx.raster.readBand(handle, 0);
const stats = ctx.raster.stats(handle, 0);
ctx.log.info(
  \`ndvi: \${handle.width}×\${handle.height}, mean \${stats.mean.toFixed(3)}, \${stats.valid} valid\`,
);
const layerId = await ctx.map.addLayer(
  "NDVI (kernel)",
  { values: ndvi, width: handle.width, height: handle.height },
  { bbox: red.bbox, palette: "ndvi", item: result.item },
);
handle.dispose();
ctx.log.info(\`layer \${layerId}\`);
return result.item;
`;

const OPenEO = `// 3 — a CDSE batch job that outlives the tab. Paste a token first.
// The job runs server-side; the tab can close while it works.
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
const raw = await ctx.raster.load(result, { asset });
const window = await ctx.raster.window(raw, { bbox: AOI, size: 512 });
await ctx.map.addLayer(
  \`openEO NDVI \${asset}\`,
  { values: window.values, width: window.width, height: window.height },
  { bbox: window.bbox, palette: "ndvi" },
);
return result;
`;

const PLUGIN = `// 4 — your own wasm plugin, running locally.
// Upload examples/plugin-template/cwgp-plugin.wasm in the Plugins panel
// (Add .wasm) first; docs/plugin-authoring.md is the guide.
const names = ctx.plugin.list();
ctx.log.info("plugins: " + (names.length === 0 ? "(none — add one first)" : names.join(", ")));
if (names.length === 0) throw new Error("add a plugin with Add .wasm first");

const name = names[0];
const result = await ctx.plugin.run(name, { tool: "echo", args: ["hello", "plugin"] });
ctx.log.info(\`\${name}: exit \${result.code}\${result.trap ? " trap: " + result.trap : ""}\`);
for (const path of Object.keys(result.files)) {
  ctx.log.info(\`\${path}: \${result.files[path].byteLength} bytes\`);
}

// The same bytes as assets on a STAC item, like every other ctx output.
ctx.log.info("assets: " + Object.keys(result.item.assets).join(", "));
return result.item;
`;

export const GALLERY: readonly GalleryExample[] = [
  {
    id: "01-star-chain",
    title: "COG windows → NDVI → layer",
    summary: "The chain the page exists for: search, windowed reads, NDVI, a palette layer.",
    account: "none",
    script: STAR_CHAIN,
    basemap: "esri",
    drawsAoi: true,
  },
  {
    id: "02-kernel-raster-math",
    title: "Raster math in the kernel",
    summary: "The curated wasm tools: raster_calculator over windowed COGs, back as a layer.",
    account: "none",
    script: KERNEL_MATH,
    basemap: "esri",
    drawsAoi: true,
  },
  {
    id: "03-openeo-job",
    title: "A CDSE batch job",
    summary: "Submit, poll, read the result — work that keeps running after the tab closes.",
    account: "cdse",
    script: OPenEO,
    basemap: "esri",
    drawsAoi: true,
  },
  {
    id: "04-plugin",
    title: "Run your own plugin",
    summary: "A wasm32-wasip1 module you built with examples/plugin-template/, run in the tab.",
    account: "none",
    script: PLUGIN,
    basemap: "esri",
    drawsAoi: false,
  },
];
