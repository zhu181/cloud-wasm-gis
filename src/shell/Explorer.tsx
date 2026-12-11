// The Explorer: choose what to search for, rather than editing the script to
// change a date. Submitting writes the search into the editor's language (a
// generated script) and runs it, so the console shows exactly what was asked —
// there is no private API between this form and the worker. The collection
// browser only selects an id; it never fetches items itself.

import { useState, type FormEvent } from "react";
import { AiPanel } from "./AiPanel.tsx";
import { Panel } from "./Panel.tsx";
import { CollectionBrowser } from "./CollectionBrowser.tsx";
import { DEFAULT_SEARCH, openEOScript, type SearchParams } from "../editor/sample.ts";
import type { CatalogueSource } from "../catalogue.ts";
import type { BBox } from "../worker/protocol.ts";

export interface ExplorerProps {
  aoi: BBox | null;
  running: boolean;
  onSearch: (params: SearchParams) => void;
  /** Runs the openEO job script for the given collection id. */
  onOpenEO: (script: string) => void;
  /** Optional thin backend, for the Plan panel's gate (docs/design/ai-tools.md §3). */
  backendUrl: string | null;
  /** Puts a generated script in the editor without running it. */
  onInsert: (script: string) => void;
  onRunScript: (script: string) => void;
}

/** Split "start/end" into its two dates; an open side becomes "". */
function split(datetime: string): [string, string] {
  const [start = "", end = ""] = datetime.split("/");
  return [start, end];
}

function join(start: string, end: string): string {
  return `${start}/${end}`;
}

function numberIn(value: string, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function Explorer({
  aoi,
  running,
  onSearch,
  onOpenEO,
  backendUrl,
  onInsert,
  onRunScript,
}: ExplorerProps) {
  const [start, setStart] = useState(() => split(DEFAULT_SEARCH.datetime)[0]);
  const [end, setEnd] = useState(() => split(DEFAULT_SEARCH.datetime)[1]);
  const [cloud, setCloud] = useState(String(DEFAULT_SEARCH.maxCloud));
  const [limit, setLimit] = useState(String(DEFAULT_SEARCH.limit));
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Partial<Record<CatalogueSource, string>>>({});

  const datetimeIsValid = start === "" || end === "" || start <= end;
  const stacCollection = chosen.stac;
  const openEOCollection = chosen.openeo;

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (aoi === null) {
      setProblem("Draw a box on the map first — a search needs an area.");
      return;
    }
    if (!datetimeIsValid) {
      setProblem("The start date is after the end date.");
      return;
    }
    setProblem(null);
    onSearch({
      ...(stacCollection === undefined ? {} : { collection: stacCollection }),
      datetime: join(start, end),
      maxCloud: numberIn(cloud, 0, 100, DEFAULT_SEARCH.maxCloud),
      limit: Math.round(numberIn(limit, 1, 100, DEFAULT_SEARCH.limit)),
    });
  }

  return (
    <>
      <Panel title="Explorer" testId="explorer">
        <form className="explorer" onSubmit={submit}>
          <p className="muted" data-testid="explorer-aoi">
            {aoi === null
              ? "No box drawn — draw one on the map."
              : `AOI ${aoi.map((value) => value.toFixed(3)).join(", ")}`}
          </p>
          <div className="explorer-fields">
            <label>
              From
              <input
                type="date"
                value={start}
                data-testid="explorer-from"
                onChange={(event) => setStart(event.target.value)}
              />
            </label>
            <label>
              To
              <input
                type="date"
                value={end}
                data-testid="explorer-to"
                onChange={(event) => setEnd(event.target.value)}
              />
            </label>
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
              }}
            />
          </details>
        </form>
      </Panel>
      <AiPanel
        aoi={aoi}
        backendUrl={backendUrl}
        running={running}
        onInsert={onInsert}
        onRun={onRunScript}
      />
    </>
  );
}
