// The COG half of the render path (docs/worker-protocol.md §2 `layer`,
// docs/design/frontend-gis-prototype.md: "worker-held COG bytes go straight
// into deck.gl's COGLayer").
//
// deck.gl is a large dependency and most sessions only ever render PNG
// images, so both packages are imported on first use — the page's first paint
// must not carry them. `MapboxOverlay` is a MapLibre control, so the map stays
// the single event surface and the overlay just stacks on top of it.

import type { Map as MapLibreMap } from "maplibre-gl";
import type { CogLayer } from "./layers.ts";
import { COGSource } from "@developmentseed/deck.gl-geotiff";
import { createCogTilePipeline, type CogTileData, type CogTextureStats } from "./cog-pipeline.ts";

/** E2e hook: the Playwright specs read this to assert every texture the
 *  pipeline created is destroyed when its tile unloads (#93d). */
declare global {
  interface Window {
    __cogTextureStats?: CogTextureStats;
  }
}

export interface CogRenderTarget {
  /** Mounts/replaces the deck.gl layers for the current registry. */
  setLayers(layers: readonly CogLayer[]): void;
  destroy(): void;
}

export async function createCogOverlay(map: MapLibreMap): Promise<CogRenderTarget> {
  const [{ MapboxOverlay }, { COGLayer }] = await Promise.all([
    import("@deck.gl/mapbox"),
    import("@developmentseed/deck.gl-geotiff"),
  ]);

  const overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  map.addControl(overlay);

  // Every pipeline shares one counter so a test can watch the whole overlay
  // for a leak: created must never drift above destroyed after tiles unload.
  const stats: CogTextureStats = { created: 0, destroyed: 0 };
  window.__cogTextureStats = stats;
  const pipelines: ReturnType<typeof createCogTilePipeline>[] = [];

  // COGLayer needs a stable input object per layer id: a new ArrayBuffer
  // reference restarts the layer's tile loading, and the registry never mutates
  // a layer's bytes in place. Opacity and visibility are props for the same
  // reason — re-adding a layer for a paint change would reload the tiles.
  // Raw COG bytes are opened into a COGSource once (cached by layer id) so the
  // opened source object is stable across setLayers calls; deck.gl paints later
  // entries on top and the registry is top-first, so the order is reversed here.
  const openedSources = new Map<
    string,
    { source: COGSource; pipeline: ReturnType<typeof createCogTilePipeline> }
  >();
  const pending = new Set<string>();
  let currentLayers: readonly CogLayer[] = [];

  const openSource = async (layer: CogLayer) => {
    if (openedSources.has(layer.id) || pending.has(layer.id)) return;
    pending.add(layer.id);
    try {
      const source = await COGSource.open(layer.bytes);
      // One pipeline per opened file: it owns the per-tile texture lifecycle
      // (docs/adr/0021) — with user callbacks deck.gl no longer destroys tile
      // textures, so the pipeline's onTileUnload does.
      const pipeline = createCogTilePipeline(source.geotiff, layer.stretch, stats);
      openedSources.set(layer.id, { source, pipeline });
      pipelines.push(pipeline);
      pending.delete(layer.id);
      overlay.setProps({ layers: deckLayers(currentLayers) });
    } catch {
      pending.delete(layer.id);
    }
  };

  const deckLayers = (layers: readonly CogLayer[]) =>
    [...layers]
      .reverse()
      .map((layer) => {
        const opened = openedSources.get(layer.id);
        if (!opened) {
          void openSource(layer);
          return null;
        }
        return new COGLayer<CogTileData | null>({
          id: `cog-${layer.id}`,
          source: opened.source,
          getTileData: opened.pipeline.getTileData,
          renderTile: opened.pipeline.renderTile,
          onTileUnload: opened.pipeline.onTileUnload,
          opacity: layer.opacity,
          visible: layer.visible,
          pickable: false,
        });
      })
      .filter((layer): layer is NonNullable<typeof layer> => layer !== null);

  return {
    setLayers(layers) {
      currentLayers = layers;
      overlay.setProps({ layers: deckLayers(layers) });
    },
    destroy() {
      map.removeControl(overlay);
      for (const pipeline of pipelines) pipeline.destroy();
      pipelines.length = 0;
      openedSources.clear();
      window.__cogTextureStats = undefined;
    },
  };
}
