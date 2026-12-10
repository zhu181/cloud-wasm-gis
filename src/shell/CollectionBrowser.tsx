// The catalogue browser: a list of collections, fetched straight from the page
// (src/catalogue.ts explains why that is allowed), with a filter. Picking one
// does not search — it changes what the Explorer's script will ask for, so the
// list can be browsed without spending a run.

import { useEffect, useState } from "react";
import {
  fetchCollections,
  filterCollections,
  type CatalogueSource,
  type CollectionSummary,
} from "../catalogue.ts";

export interface CollectionBrowserProps {
  /** Ids already picked, per catalogue, so a row can show itself as chosen. */
  chosen: Partial<Record<CatalogueSource, string>>;
  onPick: (source: CatalogueSource, collection: CollectionSummary) => void;
}

type Status = { phase: "loading" } | { phase: "ready" } | { phase: "error"; message: string };

export function CollectionBrowser({ chosen, onPick }: CollectionBrowserProps) {
  const [source, setSource] = useState<CatalogueSource>("stac");
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  const [status, setStatus] = useState<Status>({ phase: "loading" });
  const [filter, setFilter] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void fetchCollections(source, controller.signal)
      .then((list) => {
        setCollections(list);
        setStatus({ phase: "ready" });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStatus({
          phase: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return () => controller.abort();
  }, [source]);

  const visible = filterCollections(collections, filter);

  return (
    <div className="collections" data-testid="collections">
      <div className="collections-head">
        <div className="segmented" role="tablist" aria-label="Catalogue">
          {(["stac", "openeo"] as const).map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="tab"
              aria-selected={source === candidate}
              data-testid={`collections-tab-${candidate}`}
              data-selected={source === candidate ? "true" : "false"}
              onClick={() => {
                setSource(candidate);
                setStatus({ phase: "loading" });
                // A filter written for one catalogue rarely means anything in
                // the other ("landsat" is a STAC id, not an openEO one).
                setFilter("");
              }}
            >
              {candidate === "stac" ? "STAC" : "openEO"}
            </button>
          ))}
        </div>
        <input
          type="search"
          placeholder="Filter collections"
          aria-label="Filter collections"
          data-testid="collections-filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>

      {status.phase === "loading" ? (
        <p className="muted" data-testid="collections-status">
          Loading…
        </p>
      ) : status.phase === "error" ? (
        <p className="error" role="alert" data-testid="collections-status">
          {status.message}
        </p>
      ) : visible.length === 0 ? (
        <p className="muted" data-testid="collections-status">
          No collection matches “{filter}”.
        </p>
      ) : (
        <ul className="rows collection-rows" data-testid="collection-list">
          {visible.map((collection) => (
            <li key={collection.id}>
              <button
                type="button"
                className={`row collection${chosen[source] === collection.id ? " selected" : ""}`}
                data-testid="collection"
                data-collection-id={collection.id}
                data-chosen={chosen[source] === collection.id ? "true" : "false"}
                title={collection.description}
                onClick={() => onPick(source, collection)}
              >
                <span className="row-title">{collection.title}</span>
                <span className="row-meta">
                  <code>{collection.id}</code>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
