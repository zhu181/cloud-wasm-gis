import { useEffect, useRef, useState, type CSSProperties } from "react";
import { CodeEditor } from "./editor/CodeEditor.tsx";
import { OPENEO_SCRIPT, SAMPLE_SCRIPT, SEARCH_SCRIPT, runPrelude } from "./editor/sample.ts";
import { LayerPanel, StacResults } from "./map/LayerPanel.tsx";
import { MapView } from "./map/MapView.tsx";
import type { MapLayer } from "./map/layers.ts";
import { layerProvenance } from "./map/layers.ts";
import { LoginPanel } from "./shell/LoginPanel.tsx";
import { PluginPanel } from "./shell/PluginPanel.tsx";
import { Splitter } from "./shell/Splitter.tsx";
import { WorkerStatus, type WorkerStatusFacts } from "./shell/WorkerStatus.tsx";
import { PLUGIN_BUDGET_MS } from "./worker/client.ts";
import { clampEditorHeight, clampLeftWidth } from "./shell/resize.ts";
import { discoverBackend, type BackendConfig } from "./backend-config.ts";
import { createWorkerClient } from "./worker/client.ts";
import type { WorkerClient } from "./worker/client.ts";
import type { FromWorker, StacItem } from "./worker/protocol.ts";
import type { BBox } from "./worker/protocol.ts";

const milestones = [
  { id: "M1", title: "Star chain", detail: "bbox → STAC → COG → NDVI → render" },
  { id: "M2", title: "WASI plugin", detail: "drop a .wasm, run it locally" },
  { id: "M3", title: "openEO job", detail: "batch job on CDSE" },
];

export default function App() {
  const [backend, setBackend] = useState<BackendConfig | null>(null);
  // Mirrored in a ref: discovery and the worker effect can settle in either
  // order, and the handshake must not race a slow config.json.
  const backendRef = useRef<BackendConfig | null>(null);
  const [code, setCode] = useState(SAMPLE_SCRIPT);
  const [bbox, setBbox] = useState<BBox | null>(null);
  const [items, setItems] = useState<StacItem[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [layers, setLayers] = useState<MapLayer[]>([]);
  const [running, setRunning] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [plugins, setPlugins] = useState<string[]>([]);
  const [hasToken, setHasToken] = useState(false);
  const [workerFacts, setWorkerFacts] = useState<WorkerStatusFacts>({
    phase: "booting",
    protocol: null,
    bootMs: null,
    runId: null,
    startedAt: null,
  });
  // Pane sizes: null until the user drags, so the CSS defaults stay in charge.
  const [leftWidth, setLeftWidth] = useState<number | null>(null);
  const [editorHeight, setEditorHeight] = useState<number | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const leftRef = useRef<HTMLDivElement | null>(null);
  const bootAtRef = useRef(performance.now());

  const workerRef = useRef<WorkerClient | null>(null);
  const tokenRef = useRef<string | null>(null); // memory only: never localStorage, never a log
  const bboxRef = useRef<BBox | null>(null);
  const selectedRef = useRef<string | null>(null);
  const runningRef = useRef(false);
  bboxRef.current = bbox;
  selectedRef.current = selectedItemId;
  runningRef.current = running;

  useEffect(() => {
    let alive = true;
    void discoverBackend(import.meta.env.BASE_URL).then((config) => {
      if (!alive) return;
      backendRef.current = config;
      setBackend(config);
      // The worker needs the proxy URL for CDSE range reads, and a worker can
      // be spawned before discovery settles, so seed it here as well.
      workerRef.current?.init({
        accessToken: tokenRef.current,
        backendUrl: config?.backendUrl ?? null,
      });
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const client = createWorkerClient({
      onMessage: (msg: FromWorker) => handleMessage(msg),
      onWorkerError: (error) => {
        setRunning(false);
        setRunError(error.message);
        setWorkerFacts((prev) => ({ ...prev, phase: "died", runId: null, startedAt: null }));
      },
    });
    bootAtRef.current = performance.now();
    workerRef.current = client;
    client.init({
      accessToken: tokenRef.current,
      backendUrl: backendRef.current?.backendUrl ?? null,
    });
    return () => {
      client.terminate();
      workerRef.current = null;
    };
    // handleMessage is stable for the worker's lifetime (all state is functional).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleMessage(msg: FromWorker): void {
    switch (msg.type) {
      case "ready":
        setWorkerFacts((prev) => ({
          ...prev,
          phase: prev.phase === "running" ? "running" : "ready",
          protocol: msg.protocol,
          bootMs: Math.round(performance.now() - bootAtRef.current),
        }));
        break;
      case "log": {
        setLogs((prev) => [...prev.slice(-199), `${msg.level}: ${msg.message}`]);
        const data = msg.data as { kind?: string; items?: unknown } | undefined;
        if (data?.kind === "stac-items" && Array.isArray(data.items)) {
          const found = data.items as StacItem[];
          setItems(found);
          setSelectedItemId((current) =>
            current !== null && found.some((item) => item.id === current)
              ? current
              : (found[0]?.id ?? null),
          );
        }
        break;
      }
      case "progress":
        break;
      case "pluginStarted":
        // Nothing to show: the console line for the plugin arrives in `result`.
        break;
      case "layer": {
        if (msg.payload.kind === "cog") {
          const id = crypto.randomUUID();
          const layer: MapLayer = {
            kind: "cog",
            requestId: msg.layerRequestId,
            id,
            name: msg.name,
            provenance: layerProvenance(msg.item),
            bytes: msg.payload.bytes,
            opacity: 1,
            runId: msg.runId,
          };
          setLayers((prev) => [...prev, layer]);
          workerRef.current?.layerAdded(msg.runId, msg.layerRequestId, id);
          break;
        }
        if (msg.payload.kind !== "png") {
          // GeoJSON payloads arrive with the vector-layer slice.
          workerRef.current?.layerAdded(
            msg.runId,
            msg.layerRequestId,
            `unsupported-${msg.layerRequestId}`,
          );
          break;
        }
        const id = crypto.randomUUID();
        const url = URL.createObjectURL(new Blob([msg.payload.png], { type: "image/png" }));
        const layer: MapLayer = {
          kind: "png",
          requestId: msg.layerRequestId,
          id,
          name: msg.name,
          provenance: layerProvenance(msg.item),
          url,
          bbox: msg.payload.bbox,
          opacity: 1,
          runId: msg.runId,
        };
        setLayers((prev) => [...prev, layer]);
        // The ack is what resolves the worker's ctx.map.addLayer promise.
        workerRef.current?.layerAdded(msg.runId, msg.layerRequestId, id);
        break;
      }
      case "result":
        setRunning(false);
        setRunError(null);
        setWorkerFacts((prev) => ({ ...prev, phase: "ready", runId: null, startedAt: null }));
        setLogs((prev) => [
          ...prev.slice(-199),
          ...msg.stdout,
          `run finished in ${Math.round(msg.durationMs)} ms`,
        ]);
        break;
      case "error":
        setRunning(false);
        setWorkerFacts((prev) => ({ ...prev, phase: "ready", runId: null, startedAt: null }));
        setRunError(
          msg.error.hint ? `${msg.error.message} — ${msg.error.hint}` : msg.error.message,
        );
        break;
    }
  }

  function runScript(script: string, bboxOverride: BBox | null = bboxRef.current): void {
    const client = workerRef.current;
    if (client === null || runningRef.current) return;
    setRunError(null);
    setRunning(true);
    const runId = client.run(runPrelude(bboxOverride, selectedRef.current) + script);
    setWorkerFacts((prev) => ({
      ...prev,
      phase: "running",
      runId,
      startedAt: Date.now(),
    }));
  }

  function addPlugin(name: string, wasm: ArrayBuffer): void {
    workerRef.current?.addPlugin(name, wasm);
    setPlugins((prev) => (prev.includes(name) ? prev : [...prev, name]));
  }

  function handleBbox(next: BBox): void {
    setDrawing(false);
    bboxRef.current = next; // runScript reads the ref, so update it before running
    setBbox(next);
    setItems([]);
    selectedRef.current = null;
    setSelectedItemId(null);
    // Stage 1 of the star chain happens on draw: a search, no click required.
    if (!runningRef.current) runScript(SEARCH_SCRIPT, next);
  }

  return (
    <main className="app">
      <header>
        <h1>Cloud WASM GIS</h1>
        <p className="tagline">
          bbox → Sentinel-2 → COG windows → NDVI in the browser. No backend, no API key.
        </p>
        <ul className="milestones">
          {milestones.map((milestone) => (
            <li key={milestone.id}>
              <span className="id">{milestone.id}</span>
              <strong>{milestone.title}</strong>
              <span className="detail">{milestone.detail}</span>
            </li>
          ))}
        </ul>
      </header>

      <div
        className="workspace"
        ref={workspaceRef}
        style={
          leftWidth === null ? undefined : ({ "--left-width": `${leftWidth}px` } as CSSProperties)
        }
      >
        <div
          className="left"
          ref={leftRef}
          style={
            editorHeight === null
              ? undefined
              : ({ "--editor-height": `${editorHeight}px` } as CSSProperties)
          }
        >
          <CodeEditor value={code} onChange={setCode} onRun={() => runScript(code)} />
          <Splitter
            orientation="horizontal"
            label="Resize the script editor"
            testId="splitter-editor"
            onDelta={(delta) =>
              setEditorHeight((current) =>
                clampEditorHeight(
                  (current ??
                    leftRef.current?.querySelector<HTMLElement>(".editor")?.offsetHeight ??
                    352) + delta,
                  window.innerHeight,
                ),
              )
            }
          />
          <div className="left-scroll">
            <div className="toolbar">
              <button
                type="button"
                className="primary"
                data-testid="run-button"
                disabled={running}
                onClick={() => runScript(code)}
              >
                {running ? "Running…" : "Run script"}
              </button>
              <button
                type="button"
                data-testid="load-openeo-sample"
                disabled={running}
                onClick={() => setCode(OPENEO_SCRIPT)}
              >
                openEO sample
              </button>
              {runError !== null ? (
                <p className="error" data-testid="run-error" role="alert">
                  {runError}
                </p>
              ) : null}
            </div>
            <WorkerStatus
              {...workerFacts}
              plugins={plugins.length}
              tokenPresent={hasToken}
              backendUrl={backend?.backendUrl ?? null}
              budgetMs={PLUGIN_BUDGET_MS}
            />
            <StacResults
              items={items}
              selectedId={selectedItemId}
              onSelect={(id) => setSelectedItemId(id)}
            />
            <LayerPanel layers={layers} />
            <PluginPanel plugins={plugins} onAdd={addPlugin} />
            <LoginPanel
              backend={backend}
              onToken={(token) => {
                tokenRef.current = token;
                setHasToken(true);
                // The worker is where ctx.openeo runs; a fresh worker (after a
                // plugin timeout) is re-seeded from the client's stored token.
                workerRef.current?.init({
                  accessToken: token,
                  backendUrl: backendRef.current?.backendUrl ?? null,
                });
              }}
            />
            {logs.length > 0 ? (
              <details className="panel console" data-testid="console">
                <summary>Console ({logs.length})</summary>
                <pre>{logs.slice(-40).join("\n")}</pre>
              </details>
            ) : null}
          </div>
        </div>
        <Splitter
          orientation="vertical"
          label="Resize the left column"
          testId="splitter-column"
          onDelta={(delta) =>
            setLeftWidth((current) =>
              clampLeftWidth(
                (current ?? leftRef.current?.offsetWidth ?? 420) + delta,
                workspaceRef.current?.offsetWidth ?? window.innerWidth,
              ),
            )
          }
        />
        <div className="right">
          <div className="map-toolbar">
            <label>
              <input
                type="checkbox"
                data-testid="draw-bbox"
                checked={drawing}
                onChange={(event) => setDrawing(event.target.checked)}
              />{" "}
              Draw AOI
            </label>
            {bbox !== null ? <code>{bbox.map((v) => v.toFixed(3)).join(", ")}</code> : null}
          </div>
          <MapView drawing={drawing} onBbox={handleBbox} layers={layers} />
        </div>
      </div>
    </main>
  );
}
