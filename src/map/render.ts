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
  // deck.gl paints later entries on top and the registry is top-first, so the
  // order is reversed here.
  const deckLayers = (layers: readonly CogLayer[]) =>
    [...layers].reverse().map(
      (layer) =>
        new COGLayer({
          id: `cog-${layer.id}`,
          source: layer.bytes,
          opacity: layer.opacity,
          visible: layer.visible,
          pickable: false,
        }),
    );

  return {
    setLayers(layers) {
      overlay.setProps({ layers: deckLayers(layers) });
    },
    destroy() {
      map.removeControl(overlay);
    },
  };
}
