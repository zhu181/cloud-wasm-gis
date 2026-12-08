// Throwaway spike for #10 — byte→layer, the winning path from
// research/cog-bytes-to-layer.md: COG ArrayBuffer (transferred from a worker,
// no SharedArrayBuffer / COOP / COEP) → COGSource.open → deck.gl COGLayer
// mounted in MapLibre via MapboxOverlay. Not merged into src/.

import { MapboxOverlay } from "@deck.gl/mapbox";
import { COGLayer, COGSource } from "@developmentseed/deck.gl-geotiff";
import { LinearRescale } from "@developmentseed/deck.gl-raster/gpu-modules";
import { DecoderPool } from "@developmentseed/geotiff";
// The pool's built-in default uses `new Worker(new URL("./worker.js",
// import.meta.url))` inside the dependency's dist, which Vite does not
// reliably rewrite; import the worker module ourselves so the bundler owns it.
import DecoderWorker from "@developmentseed/geotiff/pool/worker?worker";
import { Map as MaplibreMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { WorkerResponse } from "./cog-worker.ts";

type SpikeResult = {
  cog: string;
  bytes: number;
  href: string;
  itemFetchMs: number;
  cogFetchMs: number;
  transferMs: number;
  openMs: number;
  firstRenderMs: number; // worker start → deck layer loaded + map idle
  heapBefore: number | undefined;
  heapAfter: number | undefined;
};

// Normalized-texture value that maps to full brightness, per COG key:
// uint8 SCL classes run 0–11 → 11/255 after u8 normalization; uint16
// Sentinel-2 reflectance (0–10000) → ~10000/65535 ≈ 0.15 after r16unorm.
const STRETCH_MAX: Record<string, number> = {
  SCL: 11 / 255,
  B01: 0.15,
};

function heapUsed(): number | undefined {
  const m = (performance as { memory?: { usedJSHeapSize: number } }).memory;
  return m ? m.usedJSHeapSize : undefined;
}

function fmtStats(r: SpikeResult): string {
  const lines = [
    `spike #10 — byte→layer (COGLayer via MapboxOverlay)`,
    `cog: ${r.cog}  bytes: ${(r.bytes / 1024).toFixed(1)} KiB`,
    ``,
    `stac item fetch:  ${r.itemFetchMs.toFixed(0)} ms`,
    `cog fetch (worker): ${r.cogFetchMs.toFixed(0)} ms`,
    `transfer to main:  ${r.transferMs.toFixed(1)} ms (structured clone/transfer)`,
    `COGSource.open:   ${r.openMs.toFixed(0)} ms`,
    `first render:     ${r.firstRenderMs.toFixed(0)} ms (worker start → idle)`,
    `heap before: ${r.heapBefore === undefined ? "n/a" : (r.heapBefore / 1048576).toFixed(1)} MiB`,
    `heap after:  ${r.heapAfter === undefined ? "n/a" : (r.heapAfter / 1048576).toFixed(1)} MiB`,
    ``,
    `url: ${r.href}`,
  ];
  return lines.join("\n");
}

async function main(): Promise<void> {
  const cog = new URLSearchParams(location.search).get("cog") ?? "SCL";
  const statsEl = document.getElementById("stats")!;

  const heapBefore = heapUsed();

  const map = new MaplibreMap({
    container: "map",
    // Key-free basemap (design doc: OSM only, no API keys).
    style: {
      version: 8,
      sources: {
        osm: {
          type: "raster",
          tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
          tileSize: 256,
          attribution: "© OpenStreetMap contributors",
        },
      },
      layers: [{ id: "osm", type: "raster", source: "osm" }],
    },
    center: [-15.6, 27.98],
    zoom: 8.5,
  });
  // Attach BEFORE starting the worker: the load event may fire while the COG
  // is in flight, and a late-attached once() would hang forever.
  const mapLoaded = new Promise<void>((resolve) => map.once("load", () => resolve()));

  // 1. worker fetches STAC item + COG bytes, transfers the ArrayBuffer.
  // (Started before the basemap finishes loading — don't gate the chain on
  //  basemap tiles.)
  const t0 = performance.now();
  const worker = new Worker(new URL("./cog-worker.ts", import.meta.url), {
    type: "module",
  });
  const reply = await new Promise<WorkerResponse>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => resolve(e.data);
    worker.onerror = (e) => reject(new Error(e.message));
    worker.postMessage({ key: cog });
  });
  const transferMs = performance.now() - t0 - (reply.ok ? reply.totalMs : 0);
  if (!reply.ok) {
    statsEl.textContent = `WORKER FAILED: ${reply.error}`;
    return;
  }
  map.fitBounds(
    [
      [reply.bbox[0], reply.bbox[1]],
      [reply.bbox[2], reply.bbox[3]],
    ],
    { padding: 32 },
  );

  // 2. main thread opens the bytes as a COGSource and mounts a COGLayer.
  const tOpen0 = performance.now();
  // let the basemap settle while the bytes are already in flight
  await mapLoaded;
  await new Promise<void>((resolve) => setTimeout(resolve, 500));
  const source = await COGSource.open(reply.buffer);
  const openMs = performance.now() - tOpen0;

  const pool = new DecoderPool({ createWorker: () => new DecoderWorker() });
  const overlay = new MapboxOverlay({
    layers: [
      new COGLayer({
        id: "cog-spike",
        source,
        pool,
        // Default pipeline renders raw normalized values — SCL classes 0–11
        // come out near black. Stretch to the data's own value range.
        renderTile: (data) => ({
          image: data.texture,
          renderPipeline: [
            {
              module: LinearRescale,
              props: { rescaleMin: 0, rescaleMax: STRETCH_MAX[cog] ?? 1 },
            },
          ],
        }),
      }),
    ],
  });
  map.addControl(overlay);

  // 3. first render = time until all deck layers report their tiles loaded.
  const deck = (overlay as unknown as { _deck?: { isLoaded: boolean } })._deck;
  const deckLayers = () =>
    (
      deck as unknown as {
        layerManager: { getLayers(): { id: string; isLoaded: boolean }[] };
      }
    )?.layerManager?.getLayers() ?? [];
  for (;;) {
    const layers = deckLayers();
    if (layers.length > 0 && layers.every((l) => l.isLoaded)) {
      // let one frame composite
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const firstRenderMs = performance.now() - t0;

  const result: SpikeResult = {
    cog,
    bytes: reply.bytes,
    href: reply.href,
    itemFetchMs: reply.itemFetchMs,
    cogFetchMs: reply.cogFetchMs,
    transferMs,
    openMs,
    firstRenderMs,
    heapBefore,
    heapAfter: heapUsed(),
  };
  (window as unknown as { __spikeResult: SpikeResult }).__spikeResult = result;
  (window as unknown as { __spikeReady: boolean }).__spikeReady = true;
  console.log("SPIKE_RESULT", JSON.stringify(result));
  statsEl.textContent = fmtStats(result);
  await new Promise((r) => setTimeout(r, 500)); // settle compositor before screenshot
}

void main().catch((err: unknown) => {
  document.getElementById("stats")!.textContent = `FAILED: ${String(err)}`;
  console.error(err);
});
