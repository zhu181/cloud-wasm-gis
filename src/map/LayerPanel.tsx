import type { LayerExtent, MapLayer } from "./layers.ts";
import { ARTIFACT_KIND_META, type ArtifactKind } from "./artifacts.ts";
import { Fragment, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Panel } from "../shell/Panel.tsx";
import { layerReachability } from "../worker/runner/stac.ts";
import type { StacItem } from "../worker/protocol.ts";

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
  onToggle(layerId: string): void;
  /** 0–100 from the slider; the registry keeps the layer's 0–1. */
  onOpacity(layerId: string, opacity: number): void;
  /** "up" is towards the top of the list, i.e. towards the viewer on the map. */
  onMove(layerId: string, direction: "up" | "down"): void;
  /** layerId → what zoom can aim at; absent while the extent is being read. */
  extents: Record<string, LayerExtent>;
  onZoom(layerId: string): void;
}

export function LayerPanel({
  layers,
  onDownload,
  onRemove,
  onToggle,
  onOpacity,
  onMove,
  extents,
  onZoom,
}: LayerPanelProps) {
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
            const extent = extents[layer.id];
            const zoomWhyId = `zoom-why-${layer.id}`;
            // Absent = still resolving; "none" = nothing will ever arrive.
            const zoomBlocked =
              extent === undefined
                ? "This layer's extent is still being read."
                : extent === "none"
                  ? "Neither the layer nor its provenance Item carries an extent."
                  : undefined;
            // Rank is the index within the layer's own tier, not the raw
            // index: the tier boundary between COGs and PNGs is immovable.
            const sameKind = layers.filter((candidate) => candidate.kind === layer.kind);
            const rank = sameKind.indexOf(layer);
            return (
              // One key on the fragment: a map row can render a divider <li>
              // before its own <li>, and both belong to the same layer.
              <Fragment key={layer.id}>
                {layer.kind === "png" && rank === 0 && sameKind.length !== layers.length ? (
                  <li className="tier-divider" key="tier-divider" aria-hidden="true" />
                ) : null}
                <li
                  className={`row layer${layer.visible ? "" : " layer-hidden"}`}
                  key={layer.id}
                  data-testid="layer-item"
                  data-name={layer.name}
                  data-kind={layer.kind}
                  data-provenance={layer.provenance}
                >
                  <span className="row-title">
                    <button
                      type="button"
                      className="eye"
                      data-testid="toggle-layer"
                      aria-pressed={layer.visible}
                      aria-label={`${layer.visible ? "Hide" : "Show"} ${layer.name}`}
                      title={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
                      onClick={() => onToggle(layer.id)}
                    >
                      {layer.visible ? "◉" : "○"}
                    </button>
                    {layer.name}
                  </span>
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
                  <span className="row-controls">
                    <button
                      type="button"
                      className="quiet"
                      data-testid="raise-layer"
                      aria-label={`Move ${layer.name} up`}
                      title={`Move ${layer.name} up`}
                      disabled={rank === 0}
                      onClick={() => onMove(layer.id, "up")}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      data-testid="lower-layer"
                      aria-label={`Move ${layer.name} down`}
                      title={`Move ${layer.name} down`}
                      disabled={rank === sameKind.length - 1}
                      onClick={() => onMove(layer.id, "down")}
                    >
                      ↓
                    </button>
                    <input
                      type="range"
                      data-testid="layer-opacity"
                      aria-label={`Opacity of ${layer.name}`}
                      min={0}
                      max={100}
                      step={5}
                      value={Math.round(layer.opacity * 100)}
                      onChange={(event) => onOpacity(layer.id, Number(event.target.value) / 100)}
                    />
                    <button
                      type="button"
                      className="quiet"
                      data-testid="zoom-layer"
                      aria-label={`Zoom to ${layer.name}`}
                      aria-describedby={zoomBlocked === undefined ? undefined : zoomWhyId}
                      title={zoomBlocked ?? `Zoom the map to ${layer.name}`}
                      disabled={zoomBlocked !== undefined}
                      onClick={() => onZoom(layer.id)}
                    >
                      Zoom
                    </button>
                    {zoomBlocked === undefined ? null : (
                      <span className="sr-only" id={zoomWhyId}>
                        {zoomBlocked}
                      </span>
                    )}
                  </span>
                </li>
              </Fragment>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

export interface StacResultsProps {
  items: readonly StacItem[];
  selectedId: string | null;
  onSelect(id: string): void;
  onDownload(): void;
}

export function StacResults({ items, selectedId, onSelect, onDownload }: StacResultsProps) {
  const empty = items.length === 0;
  // #73: an unreadable asset lists, marked, with add-as-layer disabled — the
  // scene is never hidden and the click never fails silently.
  const reach = items.map((item) => layerReachability(item));
  const unreadable = reach.filter((r) => !r.readable).length;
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
        <>
          {unreadable === 0 ? null : (
            <p className="muted reach-note" data-testid="stac-unreadable-note">
              {unreadable} of {items.length} cannot become a layer in the browser — hover a marked
              row for why. They still export.
            </p>
          )}
          <ul className="rows">
            {items.map((item, index) => {
              const verdict = reach[index];
              const readable = verdict?.readable === true;
              const reason = verdict !== undefined && !verdict.readable ? verdict.reason : "";
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`row stac${item.id === selectedId ? " selected" : ""}${readable ? "" : " unreachable"}`}
                    data-testid="stac-result"
                    data-item-id={item.id}
                    data-cloud-cover={item.properties["eo:cloud_cover"] ?? ""}
                    data-readable={readable ? "true" : "false"}
                    disabled={!readable}
                    title={
                      readable
                        ? undefined
                        : `Not readable in the browser: this item ${reason}. It stays listed (and exports); add-as-layer is disabled.`
                    }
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
                    {readable ? null : <span className="badge warn">not readable</span>}
                    <span className="row-meta">
                      {typeof item.properties["eo:cloud_cover"] === "number" ? (
                        <span>{item.properties["eo:cloud_cover"].toFixed(1)}% cloud</span>
                      ) : null}
                      <span>{item.properties.datetime?.slice(0, 10) ?? "—"}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Panel>
  );
}
