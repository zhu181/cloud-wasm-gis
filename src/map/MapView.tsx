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
import type { MapLayer } from "./layers.ts";

maplibregl.setWorkerUrl(maplibreWorkerUrl);

const BASEMAP_STYLE = {
  version: 8 as const,
  sources: {
    osm: {
      type: "raster" as const,
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      attribution: "© OpenStreetMap contributors",
    },
  },
  layers: [{ id: "osm", type: "raster" as const, source: "osm" }],
};

const DRAFT_SOURCE = "bbox-draft";

export interface MapViewProps {
  drawing: boolean;
  onBbox(bbox: BBox): void;
  layers: MapLayer[];
}

export function MapView({ drawing, onBbox, layers }: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const drawingRef = useRef(drawing);
  const onBboxRef = useRef(onBbox);
  drawingRef.current = drawing;
  onBboxRef.current = onBbox;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const map = new maplibregl.Map({
      container,
      style: BASEMAP_STYLE,
      center: [5.4, 52.1], // Netherlands: dense Sentinel-2 coverage for the sample
      zoom: 7,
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

  // Mount/remove worker layers; the registry (props.layers) is the truth.
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) return;

    const apply = () => {
      const present = new Set(layers.map((layer) => layer.id));
      for (const styleLayer of map.getStyle().layers ?? []) {
        if (!styleLayer.id.startsWith("layer-")) continue;
        const id = styleLayer.id.slice("layer-".length);
        if (!present.has(id)) {
          map.removeLayer(styleLayer.id);
          if (map.getSource(styleLayer.id) !== undefined) map.removeSource(styleLayer.id);
        }
      }
      for (const layer of layers) {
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

  return <div className="map" data-testid="map" ref={containerRef} />;
}
