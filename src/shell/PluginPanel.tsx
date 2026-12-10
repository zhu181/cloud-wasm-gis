// The plugin panel (M2): the only way wasm bytes reach a script. A sandboxed
// script cannot fetch or read files, so `ctx.plugin.run` either takes an
// ArrayBuffer the caller already has or the name of something added here.

import { useRef } from "react";
import { Panel } from "./Panel.tsx";

interface Props {
  /** Names added this session, in upload order. */
  plugins: readonly string[];
  onAdd(name: string, wasm: ArrayBuffer): void;
}

export function PluginPanel({ plugins, onAdd }: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  async function add(file: File | undefined): Promise<void> {
    if (file === undefined) return;
    onAdd(file.name, await file.arrayBuffer());
    if (inputRef.current !== null) inputRef.current.value = ""; // re-adding the same file must fire
  }

  return (
    <Panel title="Plugins" count={plugins.length} testId="plugin-panel">
      <label className="plugin-add">
        Add .wasm
        <input
          ref={inputRef}
          type="file"
          accept=".wasm,application/wasm"
          data-testid="plugin-input"
          onChange={(event) => void add(event.target.files?.[0])}
        />
      </label>
      {plugins.length === 0 ? (
        <p className="muted">
          A wasm32-wasip1 module runs locally in the worker. Inputs appear at{" "}
          <code>/work/&lt;name&gt;</code>; whatever it writes there comes back as assets.
        </p>
      ) : (
        <ul className="rows" data-testid="plugin-list">
          {plugins.map((name) => (
            <li key={name} className="row plugin" data-plugin-name={name}>
              <span className="row-title">{name}</span>
              <span className="row-meta">{`ctx.plugin.run("${name}", { tool: "…" })`}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
