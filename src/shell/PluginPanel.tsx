// The plugin panel (M2, #81): the only way wasm bytes reach a script. A
// sandboxed script cannot fetch or read files, so `ctx.plugin.run` either
// takes an ArrayBuffer the caller already has or the name of something added
// here.
//
// #81 pins the disclosure: adding a module runs *trusted code* — the WASI host
// sandboxes the filesystem to /work and nothing else, the module's own memory
// is linked in and shared with the worker, and `_start` gets a 30 s wall-clock
// budget before the worker is terminated. The panel says all four before the
// file dialog opens, because "Add .wasm" is the one button whose consequences
// cannot be undone by reloading.

import { useRef } from "react";
import { pluginIdentity, type PluginIdentity } from "../plugins.ts";
import { Panel } from "./Panel.tsx";

interface Props {
  /** Modules added this session, in upload order. */
  plugins: readonly PluginIdentity[];
  /** `identity.name` is the script-visible name, stable across versions. */
  onAdd(identity: PluginIdentity, wasm: ArrayBuffer): void;
}

export function PluginPanel({ plugins, onAdd }: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  async function add(file: File | undefined): Promise<void> {
    if (file === undefined) return;
    const wasm = await file.arrayBuffer();
    // #81: the module names itself when it carries a `cwgp` section; the
    // filename is the fallback, and the panel shows which one was used. The
    // script-visible name stays unversioned, so `run("ndvi", …)` keeps working
    // when a v1.3.0 upload replaces a v1.2.0 one; the version is display only.
    onAdd(pluginIdentity(wasm, file.name), wasm);
    if (inputRef.current !== null) inputRef.current.value = ""; // re-adding the same file must fire
  }

  return (
    <Panel title="Plugins" count={plugins.length} testId="plugin-panel">
      <details className="plugin-disclosure" data-testid="plugin-disclosure">
        <summary>Add .wasm</summary>
        <p>
          A plugin is <strong>trusted code</strong>. It runs in this tab with a WASI filesystem
          sandboxed to <code>/work</code> and nothing else: no network, no DOM, no other files. Its
          own linear memory is linked into the worker, so a module that reserves gigabytes will fail
          the tab, not the plugin. Each run gets <strong>30 seconds</strong>; past that the worker
          is terminated and the run reports a trap.
        </p>
        <label className="plugin-add">
          Choose a wasm32-wasip1 module{" "}
          <input
            ref={inputRef}
            type="file"
            accept=".wasm,application/wasm"
            data-testid="plugin-input"
            onChange={(event) => void add(event.target.files?.[0])}
          />
        </label>
      </details>
      {plugins.length === 0 ? (
        <p className="muted">
          A wasm32-wasip1 module runs locally in the worker. Inputs appear at{" "}
          <code>/work/&lt;name&gt;</code>; whatever it writes there comes back as assets. The
          contract is in{" "}
          <a
            href="https://github.com/zhu181/cloud-wasm-gis/blob/main/docs/plugin-authoring.md"
            target="_blank"
            rel="noreferrer"
          >
            the authoring guide
          </a>
          ; <code>examples/plugin-template/</code> starts one.
        </p>
      ) : (
        <ul className="rows" data-testid="plugin-list">
          {plugins.map((plugin) => (
            <li key={plugin.name} className="row plugin" data-plugin-name={plugin.name}>
              <span className="row-title">
                {plugin.name}
                {plugin.version === null ? null : `@${plugin.version}`}
              </span>
              <span className="row-meta">
                {plugin.source === "binary" ? "named by the binary" : "named by the file"}
              </span>
              <span className="row-meta">{`ctx.plugin.run("${plugin.name}", { tool: "…" })`}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
