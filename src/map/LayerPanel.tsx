import type { MapLayer } from "./layers.ts";
import { ARTIFACT_KIND_META, type ArtifactKind } from "./artifacts.ts";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { Panel } from "../shell/Panel.tsx";

interface ExportButtonProps {
  testId: string;
  buttonLabel: string;
  ariaLabel: string;
  title: string;
  /** The accessible explanation for a disabled button; its presence disables it. */
  explanation?: { id: string; text: string };
  onClick(event: ReactMouseEvent<HTMLButtonElement>): void;
}

/** One export button, disabled with an `aria-describedby` explanation if needed. */
function ExportButton({
  testId,
  buttonLabel,
  ariaLabel,
  title,
  explanation,
  onClick,
}: ExportButtonProps): ReactNode {
  return (
    <>
      <button
        type="button"
        className="quiet"
        data-testid={testId}
        aria-label={ariaLabel}
        aria-describedby={explanation?.id}
        title={explanation?.text ?? title}
        disabled={explanation !== undefined}
        onClick={onClick}
      >
        {buttonLabel}
      </button>
      {explanation === undefined ? null : (
        <span className="sr-only" id={explanation.id}>
          {explanation.text}
        </span>
      )}
    </>
  );
}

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
            const meta = ARTIFACT_KIND_META[layer.kind];
            const label = meta.label;
            const whyId = `why-${layer.id}-${meta.extension}`;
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
                    <ExportButton
                      testId={`download-${layer.kind}`}
                      buttonLabel={label}
                      ariaLabel={`Download ${layer.name} as ${label}`}
                      title={`Download the layer's own ${label} bytes`}
                      explanation={
                        empty
                          ? {
                              id: whyId,
                              text: `No encoded ${label} bytes were retained for this layer.`,
                            }
                          : undefined
                      }
                      onClick={() => onDownload(layer.id, layer.kind)}
                    />
                    <ExportButton
                      testId="download-stac-item"
                      buttonLabel="STAC"
                      ariaLabel={`Download ${layer.name}'s provenance STAC Item`}
                      title="Download the provenance STAC Item as JSON"
                      explanation={
                        layer.item === undefined
                          ? {
                              id: itemWhyId,
                              text: "This layer arrived without a provenance STAC Item.",
                            }
                          : undefined
                      }
                      onClick={() => onDownload(layer.id, "stac-item")}
                    />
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
          <ExportButton
            testId="download-scenes"
            buttonLabel="STAC"
            ariaLabel="Download this search as a STAC ItemCollection"
            title="Download the current search as a STAC ItemCollection"
            explanation={
              empty
                ? {
                    id: "scenes-download-why",
                    text: "No scenes to export — draw a box or run a search first.",
                  }
                : undefined
            }
            onClick={(event) => {
              // The button is on <summary>; do not also collapse the panel.
              event.preventDefault();
              event.stopPropagation();
              onDownload();
            }}
          />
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
