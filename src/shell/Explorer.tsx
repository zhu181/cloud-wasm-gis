// The Explorer: choose what to search for, rather than editing the script to
// change a date. Submitting writes the search into the editor's language (a
// generated script) and runs it, so the console shows exactly what was asked —
// there is no private API between this form and the worker. The collection
// browser only selects an id; it never fetches items itself.

import { useRef, useState, type FormEvent } from "react";
import { Panel } from "./Panel.tsx";
import { CollectionBrowser } from "./CollectionBrowser.tsx";
import {
  checkExplorer,
  clearFieldErrors,
  type ExplorerErrors,
  type ExplorerField,
} from "./explorer-form.ts";
import { DEFAULT_SEARCH, openEOScript, type SearchParams } from "../editor/sample.ts";
import type { CatalogueSource } from "../catalogue.ts";
import type { BBox } from "../worker/protocol.ts";

export interface ExplorerProps {
  aoi: BBox | null;
  running: boolean;
  onSearch: (params: SearchParams) => void;
  /** Runs the openEO job script for the given collection id. */
  onOpenEO: (script: string) => void;
}

/** Split "start/end" into its two dates; an open side becomes "". */
function split(datetime: string): [string, string] {
  const [start = "", end = ""] = datetime.split("/");
  return [start, end];
}

export function Explorer({ aoi, running, onSearch, onOpenEO }: ExplorerProps) {
  const [start, setStart] = useState(() => split(DEFAULT_SEARCH.datetime)[0]);
  const [end, setEnd] = useState(() => split(DEFAULT_SEARCH.datetime)[1]);
  const [cloud, setCloud] = useState(String(DEFAULT_SEARCH.maxCloud));
  const [limit, setLimit] = useState(String(DEFAULT_SEARCH.limit));
  const [problem, setProblem] = useState<string | null>(null);
  // Field-owned errors sit beside their input; `problem` is only for the form as
  // a whole (a missing AOI), which is why it keeps the lone role="alert".
  const [errors, setErrors] = useState<ExplorerErrors>({});
  const [chosen, setChosen] = useState<Partial<Record<CatalogueSource, string>>>({});
  const fromRef = useRef<HTMLInputElement>(null);
  const toRef = useRef<HTMLInputElement>(null);

  const stacCollection = chosen.stac;
  const openEOCollection = chosen.openeo;
  // The date-order message is one sentence owned by both dates.
  const dateError = errors.from ?? errors.to;

  /** A field's error clears as soon as its value changes. */
  function changed(field: ExplorerField): void {
    setErrors((current) => clearFieldErrors(current, field));
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const check = checkExplorer({
      start,
      end,
      cloud,
      limit,
      ...(stacCollection === undefined ? {} : { collection: stacCollection }),
    });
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
        </div>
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
