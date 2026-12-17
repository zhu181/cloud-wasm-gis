import type { Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
// MapLibre resolves its worker next to its own module file, which only works
// while that file is served from node_modules (dev). In a build the app lives
// in /assets/ and the derived URL 404s — the dev server then answers it with
// index.html, so the worker "loads" an HTML page and every map instance logs
// "Worker failed to load". Let Vite bundle the worker and pin its URL.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import type { BBox } from "../worker/protocol.ts";
import type { CogLayer, MapLayer, PngLayer } from "./layers.ts";
import type { CogRenderTarget } from "./render.ts";
import { BASEMAPS, basemapStyle, type BasemapId } from "./basemaps.ts";

maplibregl.setWorkerUrl(maplibreWorkerUrl);

const DRAFT_SOURCE = "bbox-draft";
/** The settled AOI. The draft stays a separate dashed layer: MapLibre's
 *  line-dasharray is not data-driven, so one layer cannot be both. */
const AOI_SOURCE = "bbox-aoi";

/** One rectangle as a GeoJSON FeatureCollection, or an empty one for null. */
function rectangleData(rect: BBox | null): GeoJSON.FeatureCollection {
  if (rect === null) return { type: "FeatureCollection", features: [] };
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [rect[0], rect[1]],
              [rect[2], rect[1]],
              [rect[2], rect[3]],
              [rect[0], rect[3]],
              [rect[0], rect[1]],
            ],
          ],
        },
      },
    ],
  };
}

export interface MapViewProps {
  basemap: BasemapId;
  drawing: boolean;
  onBbox(bbox: BBox): void;
  /** The settled AOI, kept drawn after mouseup (issue #45). */
  bbox: BBox | null;
  aoiVisible: boolean;
  layers: MapLayer[];
  /**
   * A "zoom to layer" click or a script's `ctx.map.fit`, identified by a nonce
   * so two requests for the same bbox still re-zoom. A viewport change and no
   * map state. `padding`/`maxZoom` fall back to the ctx-api defaults (48 px,
   * 14) when a script leaves them out; `requestId` is set for a script's fit
   * only, so the move can be acked back to the worker.
   */
  zoomRequest: {
    bbox: BBox;
    nonce: number;
    padding?: number;
    maxZoom?: number;
    requestId?: string;
  } | null;
  /** Called after a script-driven fit has moved the camera (worker-protocol §2). */
  onFitted?: (requestId: string) => void;
}

export function MapView({
  basemap,
  drawing,
  onBbox,
  bbox,
  aoiVisible,
  layers,
  zoomRequest,
  onFitted,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  /** deck.gl overlay for COG layers: created on first use, replaced never. */
  const cogRef = useRef<CogRenderTarget | null>(null);
  const cogCreating = useRef(false);
  const cogWanted = useRef<readonly CogLayer[]>([]);
  const drawingRef = useRef(drawing);
  const onBboxRef = useRef(onBbox);
  // Refs mirror the props for the map's own event handlers; updating them in
  // an effect keeps render pure and satisfies the refs lint rule.
  useEffect(() => {
    drawingRef.current = drawing;
    onBboxRef.current = onBbox;
  }, [drawing, onBbox]);

  /**
   * The style has been parsed, so sources and layers can be added. False until
   * then: every overlay effect below waits for it instead of for `load`.
   */
  const [styleReady, setStyleReady] = useState(false);
  // The overlays are created inside a map event handler, which runs outside
  // render, so the state they must reproduce is read through refs.
  const bboxRef = useRef(bbox);
  const aoiVisibleRef = useRef(aoiVisible);
  useEffect(() => {
    bboxRef.current = bbox;
    aoiVisibleRef.current = aoiVisible;
  }, [bbox, aoiVisible]);

  // Read through a ref: the fit effect below must not re-run (and re-fit) just
  // because App re-rendered with a fresh callback.
  const onFittedRef = useRef(onFitted);
  useEffect(() => {
    onFittedRef.current = onFitted;
  }, [onFitted]);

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

    const setRectangle = (sourceId: string, rect: BBox | null) => {
      const source = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
      if (source === undefined) return;
      void source.setData(rectangleData(rect));
    };

    const draft = (rect: BBox | null) => setRectangle(DRAFT_SOURCE, rect);

    const bboxBetween = (
      a: { lng: number; lat: number },
      b: { lng: number; lat: number },
    ): BBox => [
      Math.min(a.lng, b.lng),
      Math.min(a.lat, b.lat),
      Math.max(a.lng, b.lng),
      Math.max(a.lat, b.lat),
    ];

    // `load` waits for Map.loaded(), which asks every tile manager: with a
    // basemap whose tiles never arrive — offline, a blocked AMap, a CI runner
    // with no egress — it never fires, and the AOI would have no source to draw
    // into. `style.load` fires once the style is parsed, tiles or no tiles,
    // which is all these overlays need.
    let cancelled = false;
    map.on("style.load", () => {
      if (map.getSource(AOI_SOURCE) === undefined) {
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
        map.addSource(AOI_SOURCE, {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        });
        map.addLayer({
          id: AOI_SOURCE,
          type: "line",
          source: AOI_SOURCE,
          paint: { "line-color": "#f59e0b", "line-width": 2 },
        });
        draft(null);
      }
      // A box drawn before the style finished is already in the state: replay
      // it now, or the readout would be the only sign the drag happened.
      setRectangle(AOI_SOURCE, bboxRef.current);
      map.setLayoutProperty(AOI_SOURCE, "visibility", aoiVisibleRef.current ? "visible" : "none");
      if (!cancelled) setStyleReady(true);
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
    // The pointer left the canvas, so the drag can never finish: drop the draft
    // instead of leaving a rectangle the user has abandoned.
    map.on("mouseout", () => {
      if (!drawingRef.current || start === null) return;
      start = null;
      draft(null);
    });
    // Escape abandons the in-flight drag; the settled AOI stays untouched.
    const cancelDrag = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || start === null) return;
      start = null;
      draft(null);
    };
    document.addEventListener("keydown", cancelDrag);

    return () => {
      cancelled = true;
      document.removeEventListener("keydown", cancelDrag);
      delete (container as HTMLDivElement & { __map?: MapLibreMap }).__map;
      mapRef.current = null;
      map.remove();
    };
  }, []);

  // e2e seam: the AOI lives in the map's GeoJSON sources, which no DOM node
  // exposes; park the instance on its container so tests can read them.
  useEffect(() => {
    const container = containerRef.current;
    const map = mapRef.current;
    if (container === null || map === null) return;
    (container as HTMLDivElement & { __map?: MapLibreMap }).__map = map;
  }, []);

  // The settled AOI is a property of the bbox state, not of the draw gesture:
  // this also covers Clear (null) and the Show AOI checkbox (visibility flip,
  // the ADR-0013 idiom — never a re-add). `styleReady` is what says the source
  // exists: the style handler above replays the state it created, and this
  // effect takes over from there.
  useEffect(() => {
    if (!styleReady) return;
    const map = mapRef.current;
    if (map === null) return;
    const source = map.getSource(AOI_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source === undefined) return;
    void source.setData(rectangleData(bbox));
    map.setLayoutProperty(AOI_SOURCE, "visibility", aoiVisible ? "visible" : "none");
  }, [bbox, aoiVisible, styleReady]);

  // "Zoom to layer" and ctx.map.fit move the viewport and nothing else.
  useEffect(() => {
    if (zoomRequest === null) return;
    const map = mapRef.current;
    if (map === null) return;
    const requestId = zoomRequest.requestId;
    if (requestId === undefined) {
      map.fitBounds(zoomRequest.bbox, {
        padding: zoomRequest.padding ?? 48,
        maxZoom: zoomRequest.maxZoom ?? 14,
      });
      return;
    }
    // fitBounds flies there, so the camera is still moving when it returns:
    // the ack waits for moveend, which is what makes the script's promise mean
    // "the map has moved" rather than "the map was told to move".
    let acked = false;
    const ack = (): void => {
      if (acked) return;
      acked = true;
      map.off("moveend", ack);
      onFittedRef.current?.(requestId);
    };
    map.once("moveend", ack);
    map.fitBounds(zoomRequest.bbox, {
      padding: zoomRequest.padding ?? 48,
      maxZoom: zoomRequest.maxZoom ?? 14,
    });
    // A fit to the view the camera is already on moves nothing, so no moveend
    // would come and the promise would hang.
    if (!map.isMoving()) ack();
  }, [zoomRequest]);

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
      // Bottom-first, so the final moveLayer call leaves the registry's first
      // PNG (the top of the list) topmost. moveLayer also carries paint-prop
      // layers past ones added earlier, which is what keeps rank and the list
      // in step without ever re-adding a layer.
      for (const layer of [...pngLayers].reverse()) {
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
        } else {
          map.addSource(sourceId, { type: "image", url: layer.url, coordinates: coords });
          map.addLayer({
            id: sourceId,
            type: "raster",
            source: sourceId,
            paint: { "raster-opacity": layer.opacity, "raster-resampling": "nearest" },
          });
        }
        // Hide/show and opacity are paint flips on the existing layer: the
        // image source survives untouched, so no tiles are refetched.
        map.setLayoutProperty(sourceId, "visibility", layer.visible ? "visible" : "none");
        map.setPaintProperty(sourceId, "raster-opacity", layer.opacity);
        map.moveLayer(sourceId);
      }
      // The raster moves above the annotations, so after the loop put them
      // back on top — otherwise a run's PNG overlay buries the AOI and Show
      // AOI has nothing to show. Moving an empty-source line layer is a pure
      // ordering change.
      for (const id of [DRAFT_SOURCE, AOI_SOURCE]) {
        if (map.getLayer(id) !== undefined) map.moveLayer(id);
      }
    };

    // Same trap as the AOI: `isStyleLoaded()` and `load` both wait for the
    // basemap's tiles, so a layer arriving while they are pending would be
    // queued behind a `load` that may never come.
    if (!styleReady) return;
    apply();
  }, [layers, styleReady]);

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
    if (!styleReady) return;
    apply();
  }, [basemap, styleReady]);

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
