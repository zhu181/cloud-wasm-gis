// The Explorer: choose what to search for, rather than editing the script to
// change a date. Submitting writes the search into the editor's language (a
// generated script) and runs it, so the console shows exactly what was asked —
// there is no private API between this form and the worker. The collection
// browser only selects an id; it never fetches items itself.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Panel } from "./Panel.tsx";
import { CollectionBrowser } from "./CollectionBrowser.tsx";
import {
  checkExplorer,
  clearFieldErrors,
  DATE_PRESETS,
  presetRange,
  type DatePresetId,
  type ExplorerErrors,
  type ExplorerField,
} from "./explorer-form.ts";
import {
  DEFAULT_SEARCH,
  openEOScript,
  SCENE_SORTS,
  type SceneSort,
  type SearchParams,
} from "../editor/sample.ts";
import { fetchCollections, type CatalogueSource, type CollectionSummary } from "../catalogue.ts";
import type { BBox } from "../worker/protocol.ts";

export interface ExplorerProps {
  aoi: BBox | null;
  running: boolean;
  onSearch: (params: SearchParams) => void;
  /** The same search, one catalogue page further on (#74). `cursor` is the
   *  `next` from the previous page — the form's own fields stay untouched. */
  onPage: (params: SearchParams, cursor: string) => void;
  /** Runs the openEO job script for the given collection id. */
  onOpenEO: (script: string) => void;
  /** The previous page's `next` cursor, when the last search had another page. */
  next?: string | undefined;
}

/** Split "start/end" into its two dates; an open side becomes "". */
function split(datetime: string): [string, string] {
  const [start = "", end = ""] = datetime.split("/");
  return [start, end];
}

export function Explorer({ aoi, running, onSearch, onPage, onOpenEO, next }: ExplorerProps) {
  const [start, setStart] = useState(() => split(DEFAULT_SEARCH.datetime)[0]);
  const [end, setEnd] = useState(() => split(DEFAULT_SEARCH.datetime)[1]);
  const [cloud, setCloud] = useState(String(DEFAULT_SEARCH.maxCloud));
  const [limit, setLimit] = useState(String(DEFAULT_SEARCH.limit));
  const [sort, setSort] = useState<SceneSort>(DEFAULT_SEARCH.sort ?? "cloud");
  const [problem, setProblem] = useState<string | null>(null);
  // Field-owned errors sit beside their input; `problem` is only for the form as
  // a whole (a missing AOI), which is why it keeps the lone role="alert".
  const [errors, setErrors] = useState<ExplorerErrors>({});
  const [chosen, setChosen] = useState<Partial<Record<CatalogueSource, string>>>({});
  const fromRef = useRef<HTMLInputElement>(null);
  const toRef = useRef<HTMLInputElement>(null);
  // The collection picker (#74) needs ids + titles; the listing is the same
  // CORS-open GET the browser panel makes, so the HTTP cache answers this one.
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void fetchCollections("stac", controller.signal)
      .then(setCollections)
      // A listing that will not load is not a reason to block a search: the
      // picker falls back to "catalogue default" and the browser tab explains.
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const stacCollection = chosen.stac;
  const openEOCollection = chosen.openeo;
  // The date-order message is one sentence owned by both dates.
  const dateError = errors.from ?? errors.to;

  /** A field's error clears as soon as its value changes. */
  function changed(field: ExplorerField): void {
    setErrors((current) => clearFieldErrors(current, field));
  }

  /** The form's current values as a validated search (null while invalid). */
  function current(): ReturnType<typeof checkExplorer> {
    return checkExplorer({
      start,
      end,
      cloud,
      limit,
      sort,
      ...(stacCollection === undefined ? {} : { collection: stacCollection }),
    });
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const check = current();
    // Write the clamped values back before anything else: what the user sees is
    // what the search runs with, even when the submit is refused.
    setStart(check.values.start);
    setEnd(check.values.end);
    setCloud(check.values.cloud);
    setLimit(check.values.limit);
    setErrors(check.errors);

    const [first] = check.invalid;
    if (first !== undefined) {
      // The AOI alert is about a different field: leave it standing until a box
      // exists, so a date error cannot hide why no search ran.
      (first === "from" ? fromRef : toRef).current?.focus();
      return;
    }
    if (aoi === null) {
      setProblem("Draw a box on the map first — a search needs an area.");
      return;
    }
    setProblem(null);
    if (check.search !== null) onSearch(check.search);
  }

  return (
    <Panel title="Explorer" testId="explorer">
      {/* The form owns its rules (checkExplorer): native constraint validation
          would silently refuse the submit on max=100 and leave the typed 150
          showing, which is exactly the invisible behaviour this fixes. */}
      <form className="explorer" onSubmit={submit} noValidate>
        <p className="muted" data-testid="explorer-aoi">
          {aoi === null
            ? "No box drawn — draw one on the map."
            : `AOI ${aoi.map((value) => value.toFixed(3)).join(", ")}`}
        </p>
        <div className="explorer-fields">
          <div className="explorer-field">
            <label>
              From
              <input
                ref={fromRef}
                type="date"
                value={start}
                data-testid="explorer-from"
                aria-invalid={dateError === undefined ? undefined : true}
                aria-describedby={dateError === undefined ? undefined : "explorer-date-error"}
                onChange={(event) => {
                  setStart(event.target.value);
                  changed("from");
                }}
              />
            </label>
          </div>
          <div className="explorer-field">
            <label>
              To
              <input
                ref={toRef}
                type="date"
                value={end}
                data-testid="explorer-to"
                aria-invalid={dateError === undefined ? undefined : true}
                aria-describedby={dateError === undefined ? undefined : "explorer-date-error"}
                onChange={(event) => {
                  setEnd(event.target.value);
                  changed("to");
                }}
              />
            </label>
          </div>
          <div className="explorer-field">
            <span className="muted">Quick range</span>
            <div className="segmented" role="group" aria-label="Quick date range">
              {DATE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`explorer-preset-${preset.id}`}
                  onClick={() => {
                    const range = presetRange(preset.id as DatePresetId);
                    setStart(range.start);
                    setEnd(range.end);
                    setErrors((current) =>
                      clearFieldErrors(clearFieldErrors(current, "from"), "to"),
                    );
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
          {dateError === undefined ? null : (
            <span className="error" id="explorer-date-error" data-testid="explorer-date-error">
              {dateError}
            </span>
          )}
          <div className="explorer-field">
            <label>
              Cloud ≤ %
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={cloud}
                data-testid="explorer-cloud"
                onChange={(event) => setCloud(event.target.value)}
              />
            </label>
          </div>
          <div className="explorer-field">
            <label>
              Scenes
              <input
                type="number"
                min={1}
                max={100}
                step={1}
                value={limit}
                data-testid="explorer-limit"
                onChange={(event) => setLimit(event.target.value)}
              />
            </label>
          </div>
          <div className="explorer-field">
            <label>
              Sort
              <select
                value={sort}
                data-testid="explorer-sort"
                onChange={(event) => setSort(event.target.value as SceneSort)}
              >
                {SCENE_SORTS.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
        <label className="explorer-field explorer-collection-pick">
          <span>Collection</span>
          <select
            value={stacCollection ?? ""}
            data-testid="explorer-collection-pick"
            onChange={(event) => {
              const picked = event.target.value;
              setChosen((current) => {
                if (picked === "") {
                  const { stac: _dropped, ...rest } = current;
                  return rest;
                }
                return { ...current, stac: picked };
              });
            }}
          >
            <option value="">catalogue default</option>
            {/* The chosen id first even when the browser's list is not loaded
                yet, so the picker never shows a blank selection. */}
            {stacCollection !== undefined &&
            !collections.some((collection) => collection.id === stacCollection) ? (
              <option value={stacCollection}>{stacCollection}</option>
            ) : null}
            {collections.map((collection) => (
              <option key={collection.id} value={collection.id}>
                {collection.title === collection.id
                  ? collection.id
                  : `${collection.title} (${collection.id})`}
              </option>
            ))}
          </select>
        </label>
        <p className="muted" data-testid="explorer-collection">
          {`Search: ${stacCollection ?? "catalogue default"}`}
        </p>
        <p className="muted" data-testid="explorer-openeo-collection">
          {`openEO job: ${openEOCollection ?? "SENTINEL2_L2A"}`}
        </p>
        {problem === null ? null : (
          <p className="error" role="alert" data-testid="explorer-error">
            {problem}
          </p>
        )}
        <div className="explorer-actions">
          <button type="submit" data-testid="explorer-search" disabled={running}>
            Search scenes
          </button>
          <button
            type="button"
            data-testid="explorer-next"
            // Paging continues the previous search verbatim, so the fields
            // above are read but not re-validated against a fresh edit.
            disabled={running || next === undefined}
            title={
              next === undefined
                ? "No further page — search first, and the catalogue says when it has more."
                : "Ask the catalogue for the next page of the same search."
            }
            onClick={() => {
              const check = current();
              if (check.search !== null && next !== undefined) onPage(check.search, next);
            }}
          >
            Next page
          </button>
          <button
            type="button"
            data-testid="explorer-openeo"
            disabled={running || aoi === null}
            onClick={() => onOpenEO(openEOScript(openEOCollection ?? "SENTINEL2_L2A"))}
          >
            openEO NDVI job…
          </button>
        </div>
        <details className="explorer-collections">
          <summary>Browse collections</summary>
          <CollectionBrowser
            chosen={chosen}
            onPick={(source, collection) => {
              setChosen((current) => ({ ...current, [source]: collection.id }));
              setProblem(null);
              setErrors({});
            }}
          />
        </details>
      </form>
    </Panel>
  );
}
