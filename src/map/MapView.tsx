import type { Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
// MapLibre resolves its worker next to its own module file, which only works
// while that file is served from node_modules (dev). In a build the app lives
// in /assets/ and the derived URL 404s — the dev server then answers it with
// index.html, so the worker "loads" an HTML page and every map instance logs
// "Worker failed to load". Let Vite bundle the worker and pin its URL.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef } from "react";
import type { BBox } from "../worker/protocol.ts";
import type { CogLayer, MapLayer, PngLayer } from "./layers.ts";
import type { CogRenderTarget } from "./render.ts";
import { BASEMAPS, basemapStyle, type BasemapId } from "./basemaps.ts";

maplibregl.setWorkerUrl(maplibreWorkerUrl);

const DRAFT_SOURCE = "bbox-draft";

export interface MapViewProps {
  basemap: BasemapId;
  drawing: boolean;
  onBbox(bbox: BBox): void;
  layers: MapLayer[];
}

export function MapView({ basemap, drawing, onBbox, layers }: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  /** deck.gl overlay for COG layers: created on first use, replaced never. */
  const cogRef = useRef<CogRenderTarget | null>(null);
  const cogCreating = useRef(false);
  const cogWanted = useRef<readonly CogLayer[]>([]);
  const drawingRef = useRef(drawing);
  const onBboxRef = useRef(onBbox);
  drawingRef.current = drawing;
  onBboxRef.current = onBbox;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const map = new maplibregl.Map({
      container,
      style: basemapStyle() as maplibregl.StyleSpecification,
      // Beijing, not the Netherlands: the default basemap (AMap, ADR-0013) only
      // has imagery inside China, and the sample search needs Sentinel-2 cover.
      center: [116.391, 39.907],
      zoom: 9,
      attributionControl: { compact: true },
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

    let start: { lng: number; lat: number } | null = null;

    const draft = (bbox: BBox | null) => {
      const source = map.getSource(DRAFT_SOURCE) as maplibregl.GeoJSONSource | undefined;
      if (source === undefined) return;
      void source.setData(
        bbox === null
          ? { type: "FeatureCollection", features: [] }
          : {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: {},
                  geometry: {
                    type: "Polygon",
                    coordinates: [
                      [
                        [bbox[0], bbox[1]],
                        [bbox[2], bbox[1]],
                        [bbox[2], bbox[3]],
                        [bbox[0], bbox[3]],
                        [bbox[0], bbox[1]],
                      ],
                    ],
                  },
                },
              ],
            },
      );
    };

    const bboxBetween = (
      a: { lng: number; lat: number },
      b: { lng: number; lat: number },
    ): BBox => [
      Math.min(a.lng, b.lng),
      Math.min(a.lat, b.lat),
      Math.max(a.lng, b.lng),
      Math.max(a.lat, b.lat),
    ];

    map.on("load", () => {
      map.addSource(DRAFT_SOURCE, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
      map.addLayer({
        id: DRAFT_SOURCE,
        type: "line",
        source: DRAFT_SOURCE,
        paint: { "line-color": "#f59e0b", "line-width": 2, "line-dasharray": [2, 1] },
      });
      draft(null);
    });

    map.on("mousedown", (event: MapMouseEvent) => {
      if (!drawingRef.current) return;
      start = { lng: event.lngLat.lng, lat: event.lngLat.lat };
    });
    map.on("mousemove", (event: MapMouseEvent) => {
      if (!drawingRef.current || start === null) return;
      draft(bboxBetween(start, { lng: event.lngLat.lng, lat: event.lngLat.lat }));
    });
    map.on("mouseup", (event: MapMouseEvent) => {
      if (!drawingRef.current || start === null) return;
      const bbox = bboxBetween(start, { lng: event.lngLat.lng, lat: event.lngLat.lat });
      start = null;
      draft(null);
      const [w, s, e, n] = bbox;
      if (e - w < 1e-4 || n - s < 1e-4) return; // a click, not a drag
      onBboxRef.current(bbox);
    });

    return () => {
      mapRef.current = null;
      map.remove();
    };
  }, []);

  // Draw mode disables panning so a drag draws a box instead of moving the map.
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) return;
    if (drawing) {
      map.dragPan.disable();
      map.getCanvas().style.cursor = "crosshair";
    } else {
      map.dragPan.enable();
      map.getCanvas().style.cursor = "";
    }
  }, [drawing]);

  // Mount/remove PNG layers; the registry (props.layers) is the truth.
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) return;
    const pngLayers = layers.filter((layer): layer is PngLayer => layer.kind === "png");

    const apply = () => {
      const present = new Set(pngLayers.map((layer) => layer.id));
      for (const styleLayer of map.getStyle().layers ?? []) {
        if (!styleLayer.id.startsWith("layer-")) continue;
        const id = styleLayer.id.slice("layer-".length);
        if (!present.has(id)) {
          map.removeLayer(styleLayer.id);
          if (map.getSource(styleLayer.id) !== undefined) map.removeSource(styleLayer.id);
        }
      }
      for (const layer of pngLayers) {
        const sourceId = `layer-${layer.id}`;
        const coords: [[number, number], [number, number], [number, number], [number, number]] = [
          [layer.bbox[0], layer.bbox[3]],
          [layer.bbox[2], layer.bbox[3]],
          [layer.bbox[2], layer.bbox[1]],
          [layer.bbox[0], layer.bbox[1]],
        ];
        const source = map.getSource(sourceId) as maplibregl.ImageSource | undefined;
        if (source !== undefined) {
          source.updateImage({ url: layer.url, coordinates: coords });
          continue;
        }
        map.addSource(sourceId, { type: "image", url: layer.url, coordinates: coords });
        map.addLayer({
          id: sourceId,
          type: "raster",
          source: sourceId,
          paint: { "raster-opacity": layer.opacity, "raster-resampling": "nearest" },
        });
      }
    };

    if (map.isStyleLoaded()) apply();
    else map.once("load", apply);
  }, [layers]);

  // Switching a basemap is a visibility flip over a style that already carries
  // every basemap, so overlays and the drawing state survive it.
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) return;
    const apply = () => {
      for (const candidate of BASEMAPS) {
        if (!map.getLayer(candidate.id)) continue;
        map.setLayoutProperty(
          candidate.id,
          "visibility",
          candidate.id === basemap ? "visible" : "none",
        );
      }
    };
    if (map.isStyleLoaded()) apply();
    else map.once("load", apply);
  }, [basemap]);

  // COG layers go to deck.gl (map/render.ts): the file carries its own
  // georeferencing, so there is nothing to place — the layer reprojects on the
  // GPU. deck.gl is imported on first use, so a PNG-only session never loads it.
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) return;
    cogWanted.current = layers.filter((layer): layer is CogLayer => layer.kind === "cog");
    const wanted = cogWanted.current;

    if (wanted.length === 0) {
      cogRef.current?.setLayers([]);
      return;
    }
    if (cogRef.current !== null) {
      cogRef.current.setLayers(wanted);
      return;
    }
    if (cogCreating.current) return; // the in-flight creation flushes cogWanted
    cogCreating.current = true;
    void import("./render.ts")
      .then((module) => module.createCogOverlay(map))
      .then((target) => {
        cogRef.current = target;
        target.setLayers(cogWanted.current);
      });
  }, [layers]);

  useEffect(
    () => () => {
      cogRef.current?.destroy();
      cogRef.current = null;
    },
    [],
  );

  return <div className="map" data-testid="map" ref={containerRef} />;
}
