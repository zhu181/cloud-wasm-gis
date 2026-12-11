import type { MapLayer } from "./layers.ts";
import { Panel } from "../shell/Panel.tsx";

export interface LayerPanelProps {
  layers: MapLayer[];
}

export function LayerPanel({ layers }: LayerPanelProps) {
  return (
    <Panel title="Layers" count={layers.length} testId="layer-panel">
      {layers.length === 0 ? (
        <p className="muted">No layers yet — draw a box and run the script.</p>
      ) : (
        <ul className="rows">
          {layers.map((layer) => (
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
                {layer.aiPlanned === true && (
                  <span className="badge badge-ai" data-ai="true" title="plan written by a model">
                    ai
                  </span>
                )}
                <code>{layer.id.slice(0, 8)}</code>
              </span>
            </li>
          ))}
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
}

export function StacResults({ items, selectedId, onSelect }: StacResultsProps) {
  return (
    <Panel title="Scenes" count={items.length} testId="stac-results">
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
