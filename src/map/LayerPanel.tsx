import type { MapLayer } from "./layers.ts";
import type { ArtifactKind } from "./artifacts.ts";
import { Panel } from "../shell/Panel.tsx";

export interface LayerPanelProps {
  layers: MapLayer[];
  onDownload(layerId: string, kind: ArtifactKind): void;
  onRemove(layerId: string): void;
}

export function LayerPanel({ layers, onDownload, onRemove }: LayerPanelProps) {
  return (
    <Panel title="Layers" count={layers.length} testId="layer-panel">
      {layers.length === 0 ? (
        <p className="muted">No layers yet — draw a box and run the script.</p>
      ) : (
        <ul className="rows">
          {layers.map((layer) => {
            const empty = layer.bytes.byteLength === 0;
            const extension = layer.kind === "png" ? "png" : "tif";
            const label = layer.kind === "png" ? "PNG" : "COG";
            const whyId = `why-${layer.id}-${extension}`;
            const itemWhyId = `why-${layer.id}-json`;
            return (
              <li
                className="row layer"
                key={layer.id}
                data-testid="layer-item"
                data-name={layer.name}
                data-kind={layer.kind}
              >
                <span className="row-title">{layer.name}</span>
                <span className="row-meta">
                  <span
                    className={`badge badge-${layer.provenance}`}
                    data-provenance={layer.provenance}
                  >
                    {layer.provenance}
                  </span>
                  <span className="row-actions">
                    <button
                      type="button"
                      className="quiet"
                      data-testid={`download-${layer.kind}`}
                      aria-label={`Download ${layer.name} as ${label}`}
                      aria-describedby={empty ? whyId : undefined}
                      title={
                        empty
                          ? `No encoded ${label} bytes were retained for this layer.`
                          : `Download the layer's own ${label} bytes`
                      }
                      disabled={empty}
                      onClick={() => onDownload(layer.id, layer.kind)}
                    >
                      {label}
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      data-testid="download-stac-item"
                      aria-label={`Download ${layer.name}'s provenance STAC Item`}
                      aria-describedby={layer.item === undefined ? itemWhyId : undefined}
                      title={
                        layer.item === undefined
                          ? "This layer arrived without a provenance STAC Item."
                          : "Download the provenance STAC Item as JSON"
                      }
                      disabled={layer.item === undefined}
                      onClick={() => onDownload(layer.id, "stac-item")}
                    >
                      STAC
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      data-testid="remove-layer"
                      aria-label={`Remove ${layer.name}`}
                      onClick={() => onRemove(layer.id)}
                    >
                      Remove
                    </button>
                  </span>
                  {empty ? (
                    <span className="sr-only" id={whyId}>
                      No encoded {label} bytes were retained for this layer.
                    </span>
                  ) : null}
                  {layer.item === undefined ? (
                    <span className="sr-only" id={itemWhyId}>
                      This layer arrived without a provenance STAC Item.
                    </span>
                  ) : null}
                  <code>{layer.id.slice(0, 8)}</code>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

export interface StacResultsProps {
  items: readonly {
    id: string;
    properties: { datetime?: string; "eo:cloud_cover"?: number; platform?: string };
    assets?: Record<string, { href: string }>;
  }[];
  selectedId: string | null;
  onSelect(id: string): void;
  onDownload(): void;
}

export function StacResults({ items, selectedId, onSelect, onDownload }: StacResultsProps) {
  const empty = items.length === 0;
  return (
    <Panel
      title="Scenes"
      count={items.length}
      testId="stac-results"
      actions={
        <>
          <button
            type="button"
            className="quiet"
            data-testid="download-scenes"
            aria-label="Download this search as a STAC ItemCollection"
            aria-describedby={empty ? "scenes-download-why" : undefined}
            title={
              empty
                ? "No scenes to export — draw a box or run a search first."
                : "Download the current search as a STAC ItemCollection"
            }
            disabled={empty}
            onClick={(event) => {
              // The button is on <summary>; do not also collapse the panel.
              event.preventDefault();
              event.stopPropagation();
              onDownload();
            }}
          >
            STAC
          </button>
          {empty ? (
            <span className="sr-only" id="scenes-download-why">
              No scenes to export — draw a box or run a search first.
            </span>
          ) : null}
        </>
      }
    >
      {items.length === 0 ? (
        <p className="muted">Draw a box on the map to search Sentinel-2.</p>
      ) : (
        <ul className="rows">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`row stac${item.id === selectedId ? " selected" : ""}`}
                data-testid="stac-result"
                data-item-id={item.id}
                data-cloud-cover={item.properties["eo:cloud_cover"] ?? ""}
                onClick={() => onSelect(item.id)}
              >
                {item.assets?.thumbnail === undefined ? null : (
                  // CDSE serves the thumbnail presigned; <img> needs no CORS.
                  <img
                    className="thumb"
                    src={item.assets.thumbnail.href}
                    alt=""
                    loading="lazy"
                    width={48}
                    height={48}
                  />
                )}
                <span className="row-title">{item.id}</span>
                <span className="row-meta">
                  {typeof item.properties["eo:cloud_cover"] === "number" ? (
                    <span>{item.properties["eo:cloud_cover"].toFixed(1)}% cloud</span>
                  ) : null}
                  <span>{item.properties.datetime?.slice(0, 10) ?? "—"}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
