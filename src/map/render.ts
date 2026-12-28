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

  // COGLayer needs a stable input object per layer id: a new ArrayBuffer
  // reference restarts the layer's tile loading, and the registry never mutates
  // a layer's bytes in place. Opacity and visibility are props for the same
  // reason — re-adding a layer for a paint change would reload the tiles.
  // Raw COG bytes are opened into a COGSource once (cached by layer id) so the
  // opened source object is stable across setLayers calls; deck.gl paints later
  // entries on top and the registry is top-first, so the order is reversed here.
  const openedSources = new Map<string, COGSource>();
  const pending = new Set<string>();
  let currentLayers: readonly CogLayer[] = [];

  const openSource = async (layer: CogLayer) => {
    if (openedSources.has(layer.id) || pending.has(layer.id)) return;
    pending.add(layer.id);
    try {
      const source = await COGSource.open(layer.bytes);
      openedSources.set(layer.id, source);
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
        const source = openedSources.get(layer.id);
        if (!source) {
          void openSource(layer);
          return null;
        }
        return new COGLayer({
          id: `cog-${layer.id}`,
          source,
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
      openedSources.clear();
    },
  };
}
