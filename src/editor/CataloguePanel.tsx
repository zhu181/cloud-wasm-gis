// The in-app catalogue (#77): one searchable list over the generated tool
// catalogue, the same artifact Monaco and get_ctx_api read.
//
// Clicking a tool inserts a call skeleton at the editor's cursor instead of
// copying prose: the user still writes the bytes argument, but never the
// flag names. Safety copy is hand-authored here (it is a product statement,
// not manifest data) and lives next to the list it qualifies.

import { useMemo, useState } from "react";
import {
  TOOL_CATALOGUE,
  TOOL_CATALOGUE_VERSION,
  type CatalogueEntry,
} from "../generated/tool-catalogue.ts";
import { callSkeleton } from "./catalogue-ui.ts";

const SHOWN_LIMIT = 60;

const CATEGORIES: string[] = [...new Set(TOOL_CATALOGUE.map((entry) => entry.category))].sort();

function ToolRow(props: { entry: CatalogueEntry; onInsert: (text: string) => void }) {
  const { entry } = props;
  const [open, setOpen] = useState(false);
  const params = entry.params.filter((param) => param.name !== "output");
  return (
    <li className="tool-row" data-testid="catalogue-row" data-tool={entry.id}>
      <button
        type="button"
        className="tool-row-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tool-id">{entry.id}</span>
        {entry.unvalidated ? (
          <span
            className="badge"
            title="A manifest default is a placeholder: nobody has run this end to end"
          >
            unvalidated
          </span>
        ) : null}
      </button>
      <p className="muted tool-summary">{entry.summary}</p>
      {open ? (
        <>
          <ul className="tool-params">
            {params.map((param) => (
              <li key={param.name}>
                <code>{param.name}</code>
                {param.required ? " *" : ""}
                {" — "}
                {param.description ||
                  (param.options !== undefined && param.options.length > 0
                    ? param.options.join(" | ")
                    : (param.scalar ?? param.kind))}
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="quiet"
            data-testid="insert-tool"
            onClick={() => props.onInsert(callSkeleton(entry))}
          >
            Insert call
          </button>
        </>
      ) : null}
    </li>
  );
}

export function CataloguePanel(props: { onInsert: (text: string) => void }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return TOOL_CATALOGUE.filter(
      (entry) =>
        (category === "" || entry.category === category) &&
        (needle === "" ||
          entry.id.includes(needle) ||
          entry.summary.toLowerCase().includes(needle)),
    );
  }, [query, category]);

  return (
    <section className="panel catalogue-panel" data-testid="catalogue-panel">
      <p className="panel-title">Tools · {TOOL_CATALOGUE.length}</p>
      <div className="row-actions">
        <input
          type="search"
          className="catalogue-search"
          placeholder="Search tools"
          aria-label="Search the tool catalogue"
          data-testid="catalogue-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select
          aria-label="Filter by category"
          data-testid="catalogue-category"
          value={category}
          onChange={(event) => setCategory(event.target.value)}
        >
          <option value="">All categories</option>
          {CATEGORIES.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <p className="muted" data-testid="catalogue-count">
        {matches.length === 0
          ? "no tool matches"
          : `${matches.length} tool${matches.length === 1 ? "" : "s"}${
              matches.length > SHOWN_LIMIT ? ` (showing the first ${SHOWN_LIMIT})` : ""
            }`}
      </p>
      <p className="muted catalogue-safety" data-testid="catalogue-safety">
        A tool can only touch <code>/work</code>; outputs are capped at 50 files / 256 MiB per run
        and stdout at 64 KiB. There is no security sandbox: a tool is native code in the worker.
      </p>
      <ul className="tool-list">
        {matches.slice(0, SHOWN_LIMIT).map((entry) => (
          <ToolRow key={entry.id} entry={entry} onInsert={props.onInsert} />
        ))}
      </ul>
      <p className="muted">catalogue v{TOOL_CATALOGUE_VERSION}</p>
    </section>
  );
}
