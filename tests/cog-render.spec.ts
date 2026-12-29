// #93: the custom COG render pipeline (docs/adr/0021).
//
// deck.gl's COGLayer infers a pipeline only for unsigned-integer samples, so
// float COGs used to paint near-black or not at all while the console
// complained "Inferring render pipeline for non-unsigned integers". The
// pipeline replaces inference: every sample format draws, an explicit
// {min, max, nodata} stretch reaches the shader, and per-tile textures are
// destroyed on tile unload. Each criterion is asserted on map pixels — canvas
// presence would have passed the broken pipeline too, as artifacts.spec's old
// whitelist proved.
//
// Pixels are sampled at projected lng/lat points, not fixed fractions of the
// map element: `ctx.map.fit(bbox, {padding: 0})` letterboxes a non-square
// image, so a fixed u/v would miss the COG entirely on some viewports.

import { expect, test, type Page } from "@playwright/test";
import { COG_BASE64 } from "./helpers/cog.ts";
import { collectErrors } from "./helpers/console.ts";
import { MASKED_COG, buildMaskedCogTiff } from "./helpers/masked-cog.ts";
import { setScript } from "./helpers/script.ts";
import { STATS_COG, buildStatsCogTiff } from "./helpers/stats-cog.ts";

const TIMEOUT = 300_000;

// A 1x1 fully transparent PNG. The basemap must never put pixels under the COG
// layer (a real tile fetch would make the pixel assertions network-bound), and
// a 50%-alpha blue tile would tint every transparent COG pixel.
const BLANK_TILE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  "base64",
);
const BASEMAP_HOSTS = "appmaptile|arcgisonline|tiles\\.maps\\.eox\\.at|tile\\.openstreetmap\\.org";

function blockBasemaps(page: Page): void {
  void page.route(new RegExp(BASEMAP_HOSTS), (route) =>
    route.fulfill({
      body: BLANK_TILE,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
    }),
  );
}

/** Runs a script through the editor, waits for the COG row and the deck
 *  canvas, and fails with the console contents if the run died. */
async function runCogScript(page: Page, script: string): Promise<void> {
  await setScript(page, script);
  const row = page.locator('[data-testid="layer-item"][data-kind="cog"]');
  // On a cold dev server the first click can land before the run handler is
  // ready (the button exists, the click starts nothing); retry rather than
  // waiting out the whole timeout on a run that never began.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.getByTestId("run-button").click();
    try {
      await expect(row).toBeVisible({ timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 3) {
        const consolePane = page.getByTestId("console");
        if (!(await consolePane.evaluate((el) => (el as unknown as { open: boolean }).open))) {
          await consolePane.locator("summary").click();
        }
        const logs = await consolePane
          .locator("pre")
          .innerText()
          .catch(() => "(no console)");
        const runError = await page
          .getByTestId("run-error")
          .innerText()
          .catch(() => "(no run-error)");
        throw new Error(
          `no cog layer. console:\n${logs}\nrun-error: ${runError}\n${String(error)}`,
        );
      }
    }
  }
  // deck.gl mounts its own canvas over the MapLibre one (interleaved: false).
  await expect(page.locator(".map canvas")).toHaveCount(2, { timeout: 60_000 });
  await expect(page.getByTestId("run-error")).toHaveCount(0);
}

/** Samples the map element's screenshot at the pixel the map projects
 *  (lng, lat) to. The PNG is decoded in the page — no test-side decoder. */
async function pixelAt(
  page: Page,
  lng: number,
  lat: number,
): Promise<[number, number, number, number]> {
  const shot = await page.getByTestId("map").screenshot();
  const uv = await page.evaluate(
    ([x, y]) => {
      const el = document.querySelector('[data-testid="map"]') as HTMLDivElement & {
        __map?: { project(c: [number, number]): { x: number; y: number } };
      };
      const map = el.__map;
      if (map === undefined) throw new Error("no __map seam");
      const point = map.project([x!, y!]);
      const rect = el.getBoundingClientRect();
      return [point.x / rect.width, point.y / rect.height] as [number, number];
    },
    [lng, lat],
  );
  const dataUrl = `data:image/png;base64,${shot.toString("base64")}`;
  return page.evaluate(
    async ({ src, px, py }) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      if (ctx === null) throw new Error("no 2d context");
      ctx.drawImage(img, 0, 0);
      const x = Math.round(px * (img.width - 1));
      const y = Math.round(py * (img.height - 1));
      const d = ctx.getImageData(x, y, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!, d[3]!] as [number, number, number, number];
    },
    { src: dataUrl, px: uv[0]!, py: uv[1]! },
  );
}

/** Opaque gray within tolerance of `want` (stretch lands in 8-bit). */
const isGray = (
  [r, g, b, a]: [number, number, number, number],
  want: number,
  tolerance: number,
): boolean => a === 255 && [r, g, b].every((c) => Math.abs(c - want) <= tolerance);

/** The page's own background (`--bg: #0d1117`): what shows through a
 *  discarded COG pixel. Black (0,0,0) would be a drawn, opaque nodata value. */
const isBackground = ([r, g, b]: [number, number, number, number]): boolean =>
  Math.abs(r - 13) <= 6 && Math.abs(g - 17) <= 6 && Math.abs(b - 23) <= 6;

test("float COG paints stretched colors, with no pipeline-inference error", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // 2x2 f32, values 1..4 north-up: row 0 is the top edge.
  await runCogScript(
    page,
    "const bytes = await ctx.raster.writeCOG({ values: new Float64Array([1, 2, 3, 4]), width: 2, height: 2, epsg: 4326, transform: new Float64Array([10, 1, 0, 12, 0, -1]) }); " +
      'await ctx.map.addLayer("F", bytes, { min: 0, max: 4 }); ' +
      "await ctx.map.fit([10, 10, 12, 12], { padding: 0 });",
  );

  // The old pipeline logged "Inferring render pipeline for non-unsigned
  // integers" here and painted nothing; nothing may be logged at all now.
  expect(errors).toEqual([]);

  // One distinct stretched gray per texel: value v -> round(v/4 * 255).
  const texels: Array<[number, number, number]> = [
    [10.5, 11.5, 64],
    [11.5, 11.5, 128],
    [10.5, 10.5, 191],
    [11.5, 10.5, 255],
  ];
  for (const [lng, lat, want] of texels) {
    await expect
      .poll(async () => isGray(await pixelAt(page, lng, lat), want, 6), {
        timeout: 60_000,
        message: `texel (${lng}, ${lat}) should be gray ${want}`,
      })
      .toBe(true);
  }
});

test("uint8 COG with an explicit min/max stretches to the requested gray", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // A flat 200: with min 0 / max 255 every pixel must be gray 200 — a
  // pipeline that clamps to 0 or 255 (or drops the stretch) fails this.
  await runCogScript(
    page,
    "const bytes = await ctx.raster.writeCOG({ values: new Float64Array(16).fill(200), width: 4, height: 4, epsg: 4326, transform: new Float64Array([10, 0.4, 0, 11.6, 0, -0.4]) }); " +
      'await ctx.map.addLayer("U", bytes, { min: 0, max: 255 }); ' +
      "await ctx.map.fit([10, 10, 11.6, 11.6], { padding: 0 });",
  );
  expect(errors).toEqual([]);

  await expect
    .poll(async () => isGray(await pixelAt(page, 10.8, 10.8), 200, 3), {
      timeout: 60_000,
      message: "the image centre should be gray 200",
    })
    .toBe(true);
});

test("nodata pixels are transparent, not black", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // Column 0 carries the nodata value 0 with an explicit nodata: 0 stretch.
  const values = Array.from({ length: 16 }, (_, i) => (i % 4 === 0 ? 0 : 255));
  await runCogScript(
    page,
    `const bytes = await ctx.raster.writeCOG({ values: new Float64Array([${values.join(", ")}]), width: 4, height: 4, epsg: 4326, transform: new Float64Array([10, 0.4, 0, 11.6, 0, -0.4]) }); ` +
      'await ctx.map.addLayer("N", bytes, { min: 0, max: 255, nodata: 0 }); ' +
      "await ctx.map.fit([10, 10, 11.6, 11.6], { padding: 0 });",
  );
  expect(errors).toEqual([]);

  // Sample the texel centre: the nodata discard works on the sampled value,
  // so a linear filter across the nodata/valid boundary would blend.
  await expect
    .poll(async () => isBackground(await pixelAt(page, 10.2, 10.8)), {
      timeout: 60_000,
      message: "the nodata column must be fully transparent",
    })
    .toBe(true);
  await expect
    .poll(async () => isGray(await pixelAt(page, 11.0, 10.8), 255, 3), {
      timeout: 60_000,
      message: "valid pixels must stay opaque white",
    })
    .toBe(true);
});

test("GDAL-masked pixels are transparent, not black", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // The mask fixture's column 0 is mask-invalid; there is no nodata tag, so
  // only the mask path can hide it.
  const bytes = Buffer.from(buildMaskedCogTiff()).toString("base64");
  await runCogScript(
    page,
    `const bin = atob("${bytes}"); ` +
      "const cog = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer; " +
      `await ctx.map.addLayer("M", cog, { min: 0, max: 255, bbox: [${MASKED_COG.bbox.join(", ")}] }); ` +
      `await ctx.map.fit([${MASKED_COG.bbox.join(", ")}], { padding: 0 });`,
  );
  expect(errors).toEqual([]);

  // The mask is nearest-filtered, so its texel centres are unambiguous:
  // column 0 centre is 10.05, a valid column centre is 10.85.
  await expect
    .poll(async () => isBackground(await pixelAt(page, 10.05, 10.8)), {
      timeout: 60_000,
      message: "the masked column must be fully transparent",
    })
    .toBe(true);
  await expect
    .poll(async () => isGray(await pixelAt(page, 10.85, 10.8), 255, 3), {
      timeout: 60_000,
      message: "unmasked pixels must stay opaque white",
    })
    .toBe(true);
});

test("pipeline textures are destroyed when their tiles unload", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // A 4096px image spanning one degree: zooming in selects several tiles, so
  // the cache holds more than the single tile the fit showed.
  await runCogScript(
    page,
    "const W = 4096, H = 4096; " +
      "const bytes = await ctx.raster.writeCOG({ values: new Float64Array(W * H).fill(255), width: W, height: H, epsg: 4326, transform: new Float64Array([10, 0.001, 0, 11.024, 0, -0.001]) }); " +
      'await ctx.map.addLayer("L", bytes, { min: 0, max: 255 }); ' +
      "await ctx.map.fit([10, 10, 11.024, 11.024], { padding: 0 });",
  );

  const stats = () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __cogTextureStats?: { created: number; destroyed: number };
      };
      return w.__cogTextureStats ? { ...w.__cogTextureStats } : null;
    });

  await expect
    .poll(async () => (await stats())?.created ?? 0, { timeout: 60_000 })
    .toBeGreaterThan(0);

  // Baseline right after the fit: the fit shows the whole image at a coarse
  // zoom, before any zoomed-in tiles exist, so nothing is unloaded yet.
  const baseline = await stats();

  // Pan across the image: each new viewport selects fresh tiles.
  await page.evaluate(() => {
    const map = (
      document.querySelector('[data-testid="map"]') as HTMLDivElement & {
        __map?: { jumpTo(options: { center: [number, number]; zoom: number }): void };
      }
    ).__map;
    if (map === undefined) throw new Error("no __map seam");
    map.jumpTo({ center: [10.2, 10.8], zoom: 13 });
  });
  await expect
    .poll(async () => (await stats())?.created ?? 0, { timeout: 60_000 })
    .toBeGreaterThan(1);

  // Mid-pan eviction: deck.gl's tileset cache keeps 5x the selected tile count
  // (Tileset2D DEFAULT_CACHE_SCALE) and only prunes tiles that are neither
  // visible nor selected, so panning across the image must evict tiles that
  // left the viewport and unload their textures — before the layer is removed.
  // Asserted here so a leak during pan is caught even though removal would
  // eventually unload everything. Zoom 14 selects the full-resolution tiles.
  const targets: [number, number, number][] = [
    [10.2, 10.8, 14],
    [10.5, 10.5, 14],
    [10.8, 10.8, 14],
    [10.8, 10.2, 14],
    [10.2, 10.2, 14],
  ];
  let evicted = false;
  for (const [x, y, zoom] of targets) {
    await page.evaluate(
      ([cx, cy, z]) => {
        const map = (
          document.querySelector('[data-testid="map"]') as HTMLDivElement & {
            __map?: { jumpTo(options: { center: [number, number]; zoom: number }): void };
          }
        ).__map;
        if (map === undefined) throw new Error("no __map seam");
        map.jumpTo({ center: [cx!, cy!], zoom: z! });
      },
      [x, y, zoom],
    );
    try {
      await expect
        .poll(async () => (await stats())?.destroyed ?? 0, { timeout: 15_000 })
        .toBeGreaterThan(baseline?.destroyed ?? 0);
      evicted = true;
      break;
    } catch {
      // Not evicted at this viewport yet; keep panning.
    }
  }
  expect(evicted, "tiles evicted during pan must unload their textures").toBe(true);

  // Let in-flight tile loads settle before removing the layer: a getTileData
  // that resolves after finalize would create a texture nothing will unload.
  let last = await stats();
  let stablePolls = 0;
  await expect
    .poll(
      async () => {
        const s = await stats();
        stablePolls =
          s?.created === last?.created && s?.destroyed === last?.destroyed ? stablePolls + 1 : 0;
        last = s;
        return stablePolls >= 2;
      },
      {
        timeout: 30_000,
        intervals: [500, 500, 500],
        message: "tile loading must settle before removal",
      },
    )
    .toBe(true);

  // Removing the layer finalizes its tileset, which is what unloads every
  // cached tile. With user getTileData/renderTile callbacks deck.gl no longer
  // destroys tile textures itself, so the pipeline's onTileUnload must — or
  // created drifts above destroyed and every pan/zoom leaks GPU memory.
  const row = page.locator('[data-testid="layer-item"][data-kind="cog"]').first();
  await row.getByTestId("remove-layer").click();

  await expect
    .poll(
      async () => {
        const s = await stats();
        return s !== null && s.created > 0 && s.destroyed === s.created;
      },
      {
        timeout: 60_000,
        message: "created must equal destroyed after unloading",
      },
    )
    .toBe(true);
  expect(errors).toEqual([]);
});

test("uint8 COG with stored stats stretches with no explicit opts (#94)", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // Columns carry 1, 4, 7, 10 and the file stores stats min 1 / max 10. With
  // no opts the pipeline must stretch from them: value v -> round((v-1)/9*255).
  const bytes = Buffer.from(buildStatsCogTiff()).toString("base64");
  await runCogScript(
    page,
    `const bin = atob("${bytes}"); ` +
      "const cog = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer; " +
      `await ctx.map.addLayer("S", cog); ` +
      `await ctx.map.fit([${STATS_COG.bbox.join(", ")}], { padding: 0 });`,
  );
  expect(errors).toEqual([]);

  // Column centres: 10.05, 10.15, 10.25, 10.35 (0.1° pixels); any row centre, 10.8.
  const texels: Array<[number, number, number]> = [
    [10.05, 10.8, 0],
    [10.15, 10.8, 85],
    [10.25, 10.8, 170],
    [10.35, 10.8, 255],
  ];
  for (const [lng, lat, want] of texels) {
    await expect
      .poll(async () => isGray(await pixelAt(page, lng, lat), want, 6), {
        timeout: 60_000,
        message: `texel (${lng}, ${lat}) should be gray ${want} from stored stats`,
      })
      .toBe(true);
  }
});

test("uint8 COG without stored stats renders identity with no errors (#94)", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // Same pixels but no GDALMetadata: identity mapping, v/255. Value 10 is a
  // dark gray (10), not stretched up to 255.
  const bytes = Buffer.from(buildStatsCogTiff({ stats: false })).toString("base64");
  await runCogScript(
    page,
    `const bin = atob("${bytes}"); ` +
      "const cog = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer; " +
      `await ctx.map.addLayer("I", cog); ` +
      `await ctx.map.fit([${STATS_COG.bbox.join(", ")}], { padding: 0 });`,
  );
  expect(errors).toEqual([]);

  await expect
    .poll(async () => isGray(await pixelAt(page, 10.35, 10.8), 10, 3), {
      timeout: 60_000,
      message: "value 10 must render identity gray 10",
    })
    .toBe(true);
});

test("explicit min/max still wins over stored stats (#94)", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // Stats are 1..10; an explicit 0..255 range must win: value 10 -> gray 10.
  const bytes = Buffer.from(buildStatsCogTiff()).toString("base64");
  await runCogScript(
    page,
    `const bin = atob("${bytes}"); ` +
      "const cog = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer; " +
      `await ctx.map.addLayer("E", cog, { min: 0, max: 255 }); ` +
      `await ctx.map.fit([${STATS_COG.bbox.join(", ")}], { padding: 0 });`,
  );
  expect(errors).toEqual([]);

  await expect
    .poll(async () => isGray(await pixelAt(page, 10.35, 10.8), 10, 3), {
      timeout: 60_000,
      message: "explicit 0..255 must map value 10 to gray 10, not stretch",
    })
    .toBe(true);
});

test("the old f32 fixture still paints: COG_BASE64 through the pipeline", async ({ page }) => {
  test.setTimeout(TIMEOUT);
  const errors = collectErrors(page);
  blockBasemaps(page);
  await page.goto("/");

  // artifacts.spec exports this exact fixture byte-verbatim; here it must also
  // paint (values 1..4 with min 0 / max 4), which is what used to fail.
  const bytes = Buffer.from(COG_BASE64, "base64").toString("base64");
  await runCogScript(
    page,
    `const bin = atob("${bytes}"); ` +
      "const cog = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer; " +
      'await ctx.map.addLayer("F", cog, { min: 0, max: 4 }); ' +
      "await ctx.map.fit([4, 51.98, 4.02, 52], { padding: 0 });",
  );
  expect(errors).toEqual([]);

  // 2x2 f32, values 1..4 north-up: row 0 is the top edge.
  const texels: Array<[number, number, number]> = [
    [4.005, 51.995, 64],
    [4.015, 51.995, 128],
    [4.005, 51.985, 191],
    [4.015, 51.985, 255],
  ];
  for (const [lng, lat, want] of texels) {
    await expect
      .poll(async () => isGray(await pixelAt(page, lng, lat), want, 6), {
        timeout: 60_000,
        message: `texel (${lng}, ${lat}) should be gray ${want}`,
      })
      .toBe(true);
  }
});
