import { useEffect, useRef, useState, type CSSProperties } from "react";
import { CodeEditor, type CodeEditorApi } from "./editor/CodeEditor.tsx";
import { CataloguePanel } from "./editor/CataloguePanel.tsx";
import {
  DEFAULT_SEARCH,
  OPENEO_SCRIPT,
  SAMPLE_SCRIPT,
  resumeScript,
  runPrelude,
  searchScript,
  type SearchParams,
} from "./editor/sample.ts";

import { forgetJob, isStoredJob, loadJobs, rememberJob, type StoredJob } from "./jobs.ts";
import { createJobPoller, isSettled, type JobStatus } from "./jobsPolling.ts";
import type { PluginIdentity } from "./plugins.ts";
import { GALLERY, type GalleryExample } from "./gallery.ts";
import { LayerPanel, StacResults } from "./map/LayerPanel.tsx";
import { MapView } from "./map/MapView.tsx";
import { BASEMAPS, DEFAULT_BASEMAP, basemapById, type BasemapId } from "./map/basemaps.ts";
import type { CogLayer, LayerExtent, MapLayer } from "./map/layers.ts";
import { layerProvenance } from "./map/layers.ts";
import {
  ArtifactRegistry,
  formatBytes,
  type Artifact,
  type ArtifactKind,
} from "./map/artifacts.ts";
import { saveArtifact } from "./map/download.ts";
import { LoginPanel } from "./shell/LoginPanel.tsx";
import { JobPanel } from "./shell/JobPanel.tsx";
import { GalleryPanel } from "./shell/GalleryPanel.tsx";
import { PluginPanel } from "./shell/PluginPanel.tsx";
import { Explorer } from "./shell/Explorer.tsx";
import { Splitter } from "./shell/Splitter.tsx";
import { WorkerStatus, type WorkerStatusFacts } from "./shell/WorkerStatus.tsx";
import { RunBar } from "./shell/RunBar.tsx";
import { RunRail } from "./shell/RunRail.tsx";
import { runInitiatorLine, type RunInitiator } from "./shell/run-initiator.ts";
import type { RunResult } from "./shell/run-status.ts";
import { registerAgentTools } from "./agent/register.ts";
import type { AgentBridge, RunOutcome } from "./agent/tools.ts";
import { useElapsed } from "./shell/useElapsed.ts";
import { PLUGIN_BUDGET_MS } from "./worker/client.ts";
import { clampEditorHeight, clampLeftWidth } from "./shell/resize.ts";
import { discoverBackend, type BackendConfig } from "./backend-config.ts";
import { createProjectSaver, restoreProject, type ProjectSource } from "./project/restore.ts";
import { projectUsage } from "./project/store.ts";
import { describeProject, readProjectFile, writeProjectFile } from "./project/file.ts";
import { buildSnapshot, projectFileName, type StoredRun } from "./project/schema.ts";
import { saveProject } from "./project/store.ts";
import { createWorkerClient } from "./worker/client.ts";
import type { WorkerClient } from "./worker/client.ts";
import type { FromWorker, StacItem } from "./worker/protocol.ts";
import type { BBox } from "./worker/protocol.ts";

const BASEMAP_KEY = "cloud-wasm-gis.basemap";

/** The last basemap this browser picked; AMap unless this machine said otherwise. */
function readBasemap(): BasemapId {
  try {
    const stored = localStorage.getItem(BASEMAP_KEY);
    if (stored !== null && BASEMAPS.some((candidate) => candidate.id === stored)) {
      return stored as BasemapId;
    }
  } catch {
    // Private mode: no storage, no memory. The default still applies.
  }
  return DEFAULT_BASEMAP;
}

/**
 * Test seam for the get_artifact byte cap (ADR-0019 §5): a page opened with
 * `?maxArtifactBytes=` lowers the cap so an e2e test can reach the refusal.
 */
function readArtifactCap(): number | undefined {
  try {
    const raw = new URLSearchParams(window.location.search).get("maxArtifactBytes");
    if (raw === null) return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** One agent tool call's Run, while it is in flight. */
interface AgentRun {
  runId: string;
  logs: string[];
  layerIds: string[];
  onLog: (line: string) => void;
  resolve: (outcome: RunOutcome) => void;
}

/** A Run's `result` is one item, or a FeatureCollection of them (design §2.1). */
function countItems(item: StacItem): number {
  const features = (item as { features?: unknown[] }).features;
  return Array.isArray(features) ? features.length : 1;
}

/**
 * The header popover's links: the README's `## References`, in the same three
 * groups and with byte-identical URLs — the two lists must not drift.
 */
const references = [
  {
    group: "Specs",
    links: [
      { label: "STAC", href: "https://stacspec.org/" },
      { label: "Cloud-Optimized GeoTIFF", href: "https://cogeo.org/" },
      { label: "openEO API 1.2.0", href: "https://api.openeo.org/1.2.0/" },
      { label: "WebMCP", href: "https://webmachinelearning.github.io/webmcp/" },
    ],
  },
  {
    group: "Data",
    links: [
      { label: "Earth Search by Element 84", href: "https://element84.com/earth-search/" },
      { label: "Copernicus Data Space", href: "https://dataspace.copernicus.eu/" },
    ],
  },
  {
    group: "Software",
    links: [
      { label: "MapLibre GL JS", href: "https://maplibre.org/maplibre-gl-js/docs/" },
      { label: "deck.gl", href: "https://deck.gl/" },
      { label: "geolibre", href: "https://github.com/opengeos/geolibre-rust" },
    ],
  },
];

/**
 * The project panel (#78): export/import as `.cwgp`, plus the two lines the
 * project model may owe the user — a boot/import notice and the quota warning.
 * It lives in the left column, not the map toolbar: the toolbar's height is
 * the map's height (responsive.spec.ts), and this is a panel's concern.
 */
function ProjectPanel(props: {
  notice: string | null;
  quotaWarn: boolean;
  /** #84: a newer-build file is open; autosave is off until Export. */
  readOnly: boolean;
  onExport: () => void;
  onImport: (file: File) => void;
}) {
  return (
    <section className="panel" data-testid="project-panel">
      <p className="panel-title">Project</p>
      <div className="row-actions">
        <button
          type="button"
          className="quiet"
          data-testid="export-project"
          aria-label="Export project"
          title="Save the project as a .cwgp file"
          onClick={props.onExport}
        >
          Export
        </button>
        <label className="quiet import-label">
          <input
            type="file"
            data-testid="import-project"
            aria-label="Import project"
            accept=".cwgp,application/zip"
            style={{ display: "none" }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = ""; // re-selecting the same file must re-fire
              if (file !== undefined) props.onImport(file);
            }}
          />
          Import
        </label>
      </div>
      {props.notice !== null ? (
        <p className="muted" data-testid="project-notice">
          {props.notice}
        </p>
      ) : null}
      {props.readOnly ? (
        <p className="muted" data-testid="project-readonly">
          Read-only: this project was saved by a newer build. Autosave is off — Export to make a
          writable copy this build understands.
        </p>
      ) : null}
      {props.quotaWarn ? (
        <p className="muted" data-testid="quota-warning">
          Project storage is over 160 MB. Layers you cannot re-derive would be evicted first —
          export the project or remove layers you no longer need.
        </p>
      ) : null}
    </section>
  );
}

export default function App() {
  const [backend, setBackend] = useState<BackendConfig | null>(null);
  // Mirrored in a ref: discovery and the worker effect can settle in either
  // order, and the handshake must not race a slow config.json.
  const backendRef = useRef<BackendConfig | null>(null);
  const [code, setCode] = useState(SAMPLE_SCRIPT);
  const [bbox, setBbox] = useState<BBox | null>(null);
  // The settled AOI's visibility: a paint flip on the map's own line layer,
  // never a removal — the rectangle survives hiding like a hidden layer does.
  const [aoiVisible, setAoiVisible] = useState(true);
  const [items, setItems] = useState<StacItem[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [layers, setLayers] = useState<MapLayer[]>([]);
  // layerId → what "zoom to layer" can aim at. PNGs know their bbox at
  // registration; a COG's extent is read from its own georeferencing.
  const [extents, setExtents] = useState<Record<string, LayerExtent>>({});
  const [zoomRequest, setZoomRequest] = useState<{
    bbox: BBox;
    nonce: number;
    padding?: number;
    maxZoom?: number;
    requestId?: string;
  } | null>(null);
  const zoomNonce = useRef(0);
  // fitRequestId → the run that asked for it, so MapView's report of the move
  // can be acked to that run (worker-protocol §2 `fitDone`).
  const fitAcksRef = useRef(new Map<string, string>());
  const [running, setRunning] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  // How the previous run settled, for the Run bar's sentence. The duration
  // arrives in the worker's own message; the counts are read live at render.
  const [lastRun, setLastRun] = useState<RunResult | null>(null);
  const [plugins, setPlugins] = useState<PluginIdentity[]>([]);
  const [hasToken, setHasToken] = useState(false);
  // Job ids submitted from this browser (ADR-0015): memory of the id, nothing else.
  const [jobs, setJobs] = useState<StoredJob[]>(loadJobs);
  // #80: the panel polls CDSE for status within its limits. `expired` stops the
  // poller and asks for a re-paste; credits come along when CDSE reports them.
  const [tokenState, setTokenState] = useState<"present" | "absent" | "expired">("absent");
  const [credits, setCredits] = useState<number | null>(null);
  // Status by job id, this session only (ADR-0015 keeps the stored entry
  // id-only; the server owns status, so a reload simply asks again).
  const [jobStatuses, setJobStatuses] = useState<ReadonlyMap<string, JobStatus>>(() => new Map());
  // The poller reads statuses through a ref: a status update must not restart
  // the timer (that would reset the backoff on every single poll).
  const jobStatusesRef = useRef<ReadonlyMap<string, JobStatus>>(jobStatuses);
  jobStatusesRef.current = jobStatuses;
  // Run history (#79): newest first; persisted in the project snapshot.
  const [runHistory, setRunHistory] = useState<StoredRun[]>([]);
  // Boot restore (#78): applied once, after the legacy migration; `false`
  // until it settles so the autosaver never writes a half-booted page.
  const [restored, setRestored] = useState(false);
  // The restore notice (one line in the rail) and the quota warning (#78).
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  // #84: a project file from a newer build is open read-only. The autosaver
  // reads this through a ref (it is built once) and writes nothing while it
  // is set — autosaving would drop the fields that build wrote.
  const [projectReadOnly, setProjectReadOnly] = useState(false);
  const projectReadOnlyRef = useRef(false);
  const [quotaWarn, setQuotaWarn] = useState(false);
  // What the Explorer last asked for; a drawn box re-runs this, not the default.
  const [search, setSearch] = useState<SearchParams>(DEFAULT_SEARCH);
  // The last search's `next` cursor (#74): set when the catalogue had more
  // pages, so the Explorer's "Next page" continues the same query.
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [basemap, setBasemap] = useState<BasemapId>(readBasemap);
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
  // handleMessage only ever sees the first render's closure, so the start time
  // it needs for an error's duration has to be a ref, not the state above.
  const startedAtRef = useRef<number | null>(null);
  // The agent's Run, when one is in flight (docs/design/ai-integration.md §3.2).
  // One at a time, like the human's: the bridge refuses to start a second.
  const agentRunRef = useRef<AgentRun | null>(null);
  const runIdRef = useRef<string | null>(null);
  // The page's artifact store (ADR-0019): one per page, like the worker.
  const artifactsRef = useRef(new ArtifactRegistry());
  // Mirrors of state the autosaver's build() must read synchronously — the
  // debounce callback only ever sees the render it was created in.
  const codeRef = useRef(code);
  codeRef.current = code;
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const runsRef = useRef(runHistory);
  runsRef.current = runHistory;
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const basemapRef = useRef(basemap);
  basemapRef.current = basemap;
  const backendNameRef = useRef<string | null>(null);
  const currentInitiatorRef = useRef<RunInitiator | null>(null);
  const saverRef = useRef<ReturnType<typeof createProjectSaver> | null>(null);
  const elapsedMs = useElapsed(running, workerFacts.startedAt);

  function sinceRunStart(): number {
    return startedAtRef.current === null ? 0 : Date.now() - startedAtRef.current;
  }

  /**
   * Append a finished run to the project's history (#79) and let the autosave
   * effect carry it to IndexedDB. `logs` are the rail's tail; the snapshot
   * caps both count and bytes, so callers can pass everything they have.
   */
  function recordFinishedRun(
    runId: string,
    status: StoredRun["status"],
    durationMs: number,
    error?: string,
  ): void {
    const startedAt = startedAtRef.current;
    const run: StoredRun = {
      runId,
      startedAt: new Date(startedAt ?? Date.now()).toISOString(),
      durationMs,
      status,
      logs: logs.slice(-40),
      layerIds: layers.filter((layer) => layer.runId === runId).map((layer) => layer.id),
      initiator: currentInitiatorRef.current ?? { kind: "button" },
      ...(error !== undefined ? { error } : {}),
    };
    setRunHistory((prev) => [run, ...prev]);
  }

  function resolveAgentRun(settle: {
    status: RunOutcome["status"];
    stacItems?: number;
    elapsedMs: number;
    error?: string;
  }): void {
    const pending = agentRunRef.current;
    if (pending === null) return;
    agentRunRef.current = null;
    const outcome: RunOutcome = {
      runId: pending.runId,
      status: settle.status,
      logs: pending.logs,
      layerIds: pending.layerIds,
      stacItems: settle.stacItems ?? 0,
      elapsedMs: settle.elapsedMs,
      artifacts: artifactsRef.current.forRun(pending.runId),
    };
    if (settle.error !== undefined) outcome.error = settle.error;
    pending.resolve(outcome);
  }

  /**
   * One step for every layer row: state, artifacts, the ack that resolves the
   * worker's ctx.map.addLayer promise, and the agent's layer ids.
   *
   * The array is the display order — first row is the topmost on the map — and
   * rank is derived from it, never stored. New layers land at the top of their
   * own tier; COGs always tier above PNGs (MapboxOverlay, interleaved: false).
   */
  function registerLayer(layer: MapLayer): void {
    setLayers((prev) => {
      if (layer.kind === "cog") return [layer, ...prev];
      const firstPng = prev.findIndex((candidate) => candidate.kind === "png");
      if (firstPng === -1) return [...prev, layer];
      return [...prev.slice(0, firstPng), layer, ...prev.slice(firstPng)];
    });
    if (layer.kind === "png") {
      setExtents((prev) => ({ ...prev, [layer.id]: layer.bbox }));
    } else {
      void resolveCogExtent(layer);
    }
    artifactsRef.current.addLayer(layer);
    workerRef.current?.layerAdded(layer.runId, layer.requestId, layer.id);
    agentRunRef.current?.layerIds.push(layer.id);
  }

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
      onWorkerError: (error, info) => {
        // A worker replaced after an OOM already reported the run's failure in
        // `error`; an idle death has no run to blame. Only a crash mid-run
        // with no terminal message (yet) lands here as a run failure (#71).
        if (info.runActive) {
          setRunning(false);
          setRunError(error.message);
          setLastRun({ status: "error", ms: sinceRunStart() });
          startedAtRef.current = null;
        }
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

  // Boot persistence (#78): migrate the legacy draft once, then load the
  // stored project and hand its state to the page's own setters. Layers whose
  // bytes survived are rebuilt live; the rest land in the panel with their
  // verdict, which the LayerPanel row renders as-is (#79).
  useEffect(() => {
    let alive = true;
    void restoreProject(basemapRef.current).then((state) => {
      if (!alive) return;
      if (state !== null) {
        setCode(state.script);
        setBbox(state.aoi);
        bboxRef.current = state.aoi;
        if (BASEMAPS.some((candidate) => candidate.id === state.basemap)) {
          setBasemap(state.basemap as BasemapId);
        }
        setRunHistory(state.runs);
        const rebuilt: MapLayer[] = [];
        for (const { layer, bytes } of state.layers) {
          if (bytes !== undefined && layer.kind === "png") {
            rebuilt.push({
              kind: "png",
              requestId: `restored-${layer.id}`,
              id: layer.id,
              name: layer.name,
              provenance: layer.provenance,
              url: URL.createObjectURL(new Blob([bytes], { type: "image/png" })),
              bbox: layer.bbox ?? [0, 0, 1, 1],
              bytes,
              item: layer.item,
              opacity: layer.opacity,
              visible: layer.visible,
              runId: layer.runId,
            });
          } else if (bytes !== undefined && layer.kind === "cog") {
            rebuilt.push({
              kind: "cog",
              requestId: `restored-${layer.id}`,
              id: layer.id,
              name: layer.name,
              provenance: layer.provenance,
              bytes,
              item: layer.item,
              opacity: layer.opacity,
              visible: layer.visible,
              runId: layer.runId,
            });
          } else {
            // A descriptor-only layer (#79): its bytes are gone. It stays in
            // the panel as a row the user can see and remove; the map cannot
            // draw it, and pretending otherwise would be the lie #79 bans.
          }
        }
        // Descriptor rows need to exist in `layers` for the panel, but the
        // map only takes live layers — so they are filtered at the boundary.
        setLayers(rebuilt);
        const derived = state.layers.length - rebuilt.length;
        setProjectNotice(
          derived === 0
            ? `restored project: ${rebuilt.length} layer${rebuilt.length === 1 ? "" : "s"}`
            : `restored project: ${rebuilt.length} live, ${derived} to re-derive or gone`,
        );
      }
      setRestored(true);
    });
    return () => {
      alive = false;
    };
    // Runs once; the basemap read is the boot value by definition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The one autosaver (#78): built once, reads live state through refs, and
  // writes only after boot restore settled — the first save would otherwise
  // clobber the stored project with the boot-time sample.
  useEffect(() => {
    if (!restored || saverRef.current !== null) return;
    const source: ProjectSource = {
      script: () => codeRef.current,
      sample: () => codeRef.current === SAMPLE_SCRIPT,
      readOnly: () => projectReadOnlyRef.current,
      aoi: () => bboxRef.current,
      basemap: () => basemapRef.current,
      layers: () =>
        layersRef.current.map((layer) => ({
          layer: {
            id: layer.id,
            name: layer.name,
            kind: layer.kind,
            provenance: layer.provenance,
            opacity: layer.opacity,
            visible: layer.visible,
            runId: layer.runId,
            ...(layer.item !== undefined ? { item: layer.item } : {}),
            ...(layer.kind === "png" ? { bbox: layer.bbox } : {}),
          },
          bytes: layer.bytes,
        })),
      runs: () => runsRef.current,
      jobs: () =>
        jobsRef.current.map((job) => ({
          id: job.id,
          title: job.title,
          submittedAt: job.submittedAt,
        })),
      backend: () => backendNameRef.current,
      tools: () => [],
    };
    const saver = createProjectSaver(source, () => {
      void projectUsage().then((usage) => setQuotaWarn(usage?.warn ?? false));
    });
    saverRef.current = saver;
    const onHide = () => {
      if (document.visibilityState === "hidden") void saver.flush();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      saver.dispose();
      saverRef.current = null;
    };
  }, [restored]);

  // Every edit schedules a write two seconds out (#78). The effects below
  // cover the four things a project remembers: text, AOI, basemap, layers.
  useEffect(() => {
    if (restored) saverRef.current?.schedule();
  }, [restored, code, bbox, layers, runHistory, basemap]);

  // #80: the Jobs panel polls CDSE for job status, within the platform's
  // limits (src/jobsPolling.ts owns the 12 req/min floor, the single-in-flight
  // rule and the backoff). The poller lives on the main thread so a poll can
  // never queue behind a script run, and stops the moment the token is gone,
  // dead (401 → re-paste prompt) or there is nothing unfinished to watch.
  useEffect(() => {
    if (!hasToken || jobs.length === 0) return;
    const poller = createJobPoller({
      getToken: () => tokenRef.current,
      getJobIds: () =>
        jobs
          .filter((job) => {
            const status = jobStatusesRef.current.get(job.id);
            return status === undefined || !isSettled(status);
          })
          .map((job) => job.id),
      onStatus: (id, status) => setJobStatuses((current) => new Map(current).set(id, status)),
      onAuthError: () => setTokenState("expired"),
      onCredits: (budget) => setCredits(budget),
    });
    poller.start();
    return () => poller.stop();
  }, [hasToken, jobs]);

  // Agent tools (docs/design/ai-integration.md §3.4): registered once for the
  // page's lifetime over the worker the Run button already drives. No second
  // runtime, no second API — a tool call is a Run. Registration failing only
  // costs the tools; the page keeps working.
  useEffect(() => {
    const bridge: AgentBridge = {
      run(script, onLog, signal) {
        return new Promise<RunOutcome>((resolve) => {
          const client = workerRef.current;
          const refuse = (error: string, status: RunOutcome["status"] = "error") =>
            resolve({
              runId: "",
              status,
              logs: [],
              layerIds: [],
              stacItems: 0,
              elapsedMs: 0,
              artifacts: [],
              error,
            });
          if (client === null) return refuse("the worker is not ready");
          if (runningRef.current) return refuse("a run is already in progress");
          if (signal.aborted) return refuse("the call was cancelled", "cancelled");
          const pending: AgentRun = { runId: "", logs: [], layerIds: [], onLog, resolve };
          agentRunRef.current = pending;
          const runId = runScript(script, { kind: "agent", tool: "run_script" });
          if (runId === null) {
            agentRunRef.current = null;
            return refuse("a run is already in progress");
          }
          pending.runId = runId;
          runIdRef.current = runId;
          signal.addEventListener("abort", () => client.cancel(runId), { once: true });
        });
      },
      cancel() {
        workerRef.current?.cancel(agentRunRef.current?.runId ?? "");
      },
      getArtifact(query) {
        return artifactsRef.current.get(query.runId, query.name, query.kind);
      },
    };
    void registerAgentTools(bridge, { maxArtifactBytes: readArtifactCap() }).catch(
      (error: unknown) => console.warn("agent tools not registered:", error),
    );
    // runScript only reads refs and stable setters, like handleMessage above.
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
        const line = `${msg.level}: ${msg.message}`;
        setLogs((prev) => [...prev.slice(-199), line]);
        agentRunRef.current?.onLog(line);
        agentRunRef.current?.logs.push(line);
        const data = msg.data as
          | { kind?: string; items?: unknown; job?: unknown; matched?: unknown; next?: unknown }
          | undefined;
        if (data?.kind === "stac-items" && Array.isArray(data.items)) {
          const found = data.items as StacItem[];
          setItems(found);
          setNextCursor(typeof data.next === "string" ? data.next : undefined);
          const runId = runIdRef.current;
          if (runId !== null) {
            artifactsRef.current.setSearch(
              runId,
              found,
              typeof data.matched === "number" ? data.matched : found.length,
              typeof data.next === "string" ? data.next : undefined,
            );
          }
          setSelectedItemId((current) =>
            current !== null && found.some((item) => item.id === current)
              ? current
              : (found[0]?.id ?? null),
          );
        }
        if (data?.kind === "openeo-job" && isStoredJob(data.job)) {
          setJobs(rememberJob(data.job));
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
            stretch: msg.payload.stretch,
            item: msg.item,
            opacity: 1,
            visible: true,
            runId: msg.runId,
          };
          registerLayer(layer);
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
          bytes: msg.payload.png,
          item: msg.item,
          opacity: 1,
          visible: true,
          runId: msg.runId,
        };
        registerLayer(layer);
        break;
      }
      case "fit": {
        // A script's ctx.map.fit goes through the same seam as "zoom to layer",
        // tagged so MapView can report the move once the camera has arrived.
        fitAcksRef.current.set(msg.fitRequestId, msg.runId);
        zoomNonce.current += 1;
        setZoomRequest({
          bbox: msg.bbox,
          nonce: zoomNonce.current,
          requestId: msg.fitRequestId,
          ...(msg.padding !== undefined ? { padding: msg.padding } : {}),
          ...(msg.maxZoom !== undefined ? { maxZoom: msg.maxZoom } : {}),
        });
        break;
      }
      case "result":
        resolveAgentRun({
          status: "ok",
          stacItems: countItems(msg.item),
          elapsedMs: Math.round(msg.durationMs),
        });
        setRunning(false);
        setRunError(null);
        setLastRun({ status: "ok", ms: msg.durationMs });
        recordFinishedRun(msg.runId, "ok", Math.round(msg.durationMs));
        startedAtRef.current = null;
        setWorkerFacts((prev) => ({ ...prev, phase: "ready", runId: null, startedAt: null }));
        setLogs((prev) => [
          ...prev.slice(-199),
          ...msg.stdout,
          `run finished in ${Math.round(msg.durationMs)} ms`,
        ]);
        break;
      case "error":
        resolveAgentRun(
          msg.error.code === "CANCELED"
            ? { status: "cancelled", elapsedMs: sinceRunStart() }
            : {
                status: "error",
                elapsedMs: sinceRunStart(),
                error: msg.error.hint
                  ? `${msg.error.message} — ${msg.error.hint}`
                  : msg.error.message,
              },
        );
        setRunning(false);
        setLastRun({ status: "error", ms: sinceRunStart() });
        const cancelled = msg.error.code === "CANCELED";
        recordFinishedRun(
          msg.runId,
          cancelled ? "cancelled" : "error",
          sinceRunStart(),
          msg.error.message,
        );
        startedAtRef.current = null;
        setWorkerFacts((prev) => ({ ...prev, phase: "ready", runId: null, startedAt: null }));
        setRunError(
          msg.error.hint ? `${msg.error.message} — ${msg.error.hint}` : msg.error.message,
        );
        break;
    }
  }

  function runScript(
    script: string,
    initiator: RunInitiator,
    bboxOverride: BBox | null = bboxRef.current,
  ): string | null {
    const client = workerRef.current;
    if (client === null || runningRef.current) return null;
    setRunError(null);
    setLastRun(null);
    setRunning(true);
    // The rail shows every Run's transcript, so it opens with who started it —
    // an agent-triggered run is otherwise indistinguishable from one the human
    // started, and the same console holds both (GLOSSARY "Run").
    setLogs((prev) => [...prev.slice(-199), runInitiatorLine(initiator)]);
    currentInitiatorRef.current = initiator;
    startedAtRef.current = Date.now();
    const runId = client.run(runPrelude(bboxOverride, selectedRef.current) + script);
    runIdRef.current = runId;
    setWorkerFacts((prev) => ({
      ...prev,
      phase: "running",
      runId,
      startedAt: Date.now(),
    }));
    return runId;
  }

  function addPlugin(identity: PluginIdentity, wasm: ArrayBuffer): void {
    workerRef.current?.addPlugin(identity.name, wasm);
    setPlugins((prev) =>
      prev.some((plugin) => plugin.name === identity.name)
        ? prev.map((plugin) => (plugin.name === identity.name ? identity : plugin))
        : [...prev, identity],
    );
  }

  function handleBbox(next: BBox): void {
    setDrawing(false);
    bboxRef.current = next; // runScript reads the ref, so update it before running
    setBbox(next);
    setItems([]);
    artifactsRef.current.clearSearch();
    selectedRef.current = null;
    setSelectedItemId(null);
    // Stage 1 of the star chain happens on draw: a search, no click required.
    if (!runningRef.current) runScript(searchScript(search), { kind: "explorer" }, next);
  }

  /** One export, one rail line (ADR-0019 §3). Disabled controls never get here. */
  function exportArtifact(artifact: Artifact | undefined): void {
    if (artifact === undefined) return;
    const filename = saveArtifact(artifact);
    setLogs((prev) => [
      ...prev.slice(-199),
      `exported ${filename}, ${formatBytes(artifact.data.byteLength)}`,
    ]);
  }

  function exportLayer(layerId: string, kind: ArtifactKind): void {
    exportArtifact(artifactsRef.current.getLayer(layerId, kind));
  }

  /** Export the whole project as a `.cwgp` file (#78). */
  function exportProject(): void {
    const snapshot = buildSnapshot({
      script: codeRef.current,
      sample: codeRef.current === SAMPLE_SCRIPT,
      aoi: bboxRef.current,
      basemap: basemapRef.current,
      layers: layersRef.current.map((layer) => ({
        layer: {
          id: layer.id,
          name: layer.name,
          kind: layer.kind,
          provenance: layer.provenance,
          opacity: layer.opacity,
          visible: layer.visible,
          runId: layer.runId,
          ...(layer.item !== undefined ? { item: layer.item } : {}),
          ...(layer.kind === "png" ? { bbox: layer.bbox } : {}),
        },
        bytes: layer.bytes,
      })),
      runs: runsRef.current,
      jobs: jobsRef.current.map((job) => ({
        id: job.id,
        title: job.title,
        submittedAt: job.submittedAt,
      })),
      tools: [],
      backend: backendNameRef.current,
    });
    const blobs = new Map<string, ArrayBuffer>();
    for (const layer of layersRef.current) blobs.set(`blobs/${layer.id}`, layer.bytes);
    const bytes = writeProjectFile(snapshot, blobs);
    const filename = projectFileName();
    const url = URL.createObjectURL(
      new Blob([bytes.slice().buffer as ArrayBuffer], { type: "application/octet-stream" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
    setLogs((prev) => [
      ...prev.slice(-199),
      `exported ${filename}, ${formatBytes(bytes.byteLength)}`,
    ]);
  }

  /**
   * Open a gallery example (#83): fetch its project file and take the exact
   * import path a user's file takes, so the gallery cannot drift from the
   * reader. A 404 here is a broken gallery, not a user error — it says so.
   */
  async function openGalleryExample(example: GalleryExample): Promise<void> {
    const response = await fetch(`examples/${example.id}.cwgp`);
    if (!response.ok) {
      setProjectNotice(
        `the example "${example.title}" is missing from this deployment (${response.status})`,
      );
      return;
    }
    await importProject(new File([await response.arrayBuffer()], `${example.id}.cwgp`));
    setLogs((prev) => [...prev.slice(-199), `opened example ${example.id}`]);
  }

  /** Import a `.cwgp` file: parse, then apply it as the one project (#78). */
  async function importProject(file: File): Promise<void> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const read = readProjectFile(bytes);
    if (!read.ok) {
      setProjectNotice(read.error);
      return;
    }
    const { snapshot, blobs } = read.project;
    // #84: a newer file is open read-only, so it is not written to storage at
    // all — a reload would otherwise reopen the older project and look like
    // data loss. The notice says so.
    setProjectReadOnly(read.readOnly);
    projectReadOnlyRef.current = read.readOnly;
    if (!read.readOnly) {
      // The file becomes the one project: write it first, so a reload after a
      // failed apply still opens it, then apply it to the live page.
      const saved = await saveProject(snapshot, blobs);
      if (saved === null) {
        setProjectNotice("the browser refused to store the project (private mode?)");
        return;
      }
    }
    setCode(snapshot.script);
    setBbox(snapshot.aoi);
    bboxRef.current = snapshot.aoi;
    if (BASEMAPS.some((candidate) => candidate.id === snapshot.view.basemap)) {
      setBasemap(snapshot.view.basemap as BasemapId);
    }
    setRunHistory(snapshot.runs);
    // Layers rebuild exactly like boot restore: bytes for `restored`, a
    // panel-only row (not even that, yet) for the other two verdicts.
    const rebuilt: MapLayer[] = [];
    for (const layer of snapshot.layers) {
      const data = layer.blob === undefined ? undefined : (blobs.get(layer.blob) ?? undefined);
      if (data === undefined) continue;
      if (layer.kind === "png") {
        rebuilt.push({
          kind: "png",
          requestId: `imported-${layer.id}`,
          id: layer.id,
          name: layer.name,
          provenance: layer.provenance,
          url: URL.createObjectURL(new Blob([data], { type: "image/png" })),
          bbox: layer.bbox ?? [0, 0, 1, 1],
          bytes: data,
          item: layer.item,
          opacity: layer.opacity,
          visible: layer.visible,
          runId: layer.runId,
        });
      } else {
        rebuilt.push({
          kind: "cog",
          requestId: `imported-${layer.id}`,
          id: layer.id,
          name: layer.name,
          provenance: layer.provenance,
          bytes: data,
          item: layer.item,
          opacity: layer.opacity,
          visible: layer.visible,
          runId: layer.runId,
        });
      }
    }
    for (const layer of layersRef.current) {
      if (layer.kind === "png") URL.revokeObjectURL(layer.url);
    }
    setLayers(rebuilt);
    setProjectNotice(
      read.readOnly
        ? `opened read-only (newer schema): ${describeProject(snapshot)} — Export to make a writable copy`
        : `imported: ${describeProject(snapshot)}`,
    );
  }

  function removeLayer(layerId: string): void {
    const layer = layers.find((candidate) => candidate.id === layerId);
    if (layer === undefined) return;
    // The page created this URL for the layer; dropping the layer drops it too.
    if (layer.kind === "png") URL.revokeObjectURL(layer.url);
    artifactsRef.current.removeLayer(layerId);
    setLayers((prev) => prev.filter((candidate) => candidate.id !== layerId));
    // Extents leave with their layer: the record only ever mirrors the
    // registry, and a leaked key would grow for the life of the tab.
    setExtents((prev) => {
      if (!(layerId in prev)) return prev;
      const next = { ...prev };
      delete next[layerId];
      return next;
    });
  }

  /** Hiding is a paint flip on the map; the registry row stays put. */
  function toggleLayer(layerId: string): void {
    setLayers((prev) =>
      prev.map((layer) => (layer.id === layerId ? { ...layer, visible: !layer.visible } : layer)),
    );
  }

  /** 0–100 in the UI, the layer's 0–1 in the registry. */
  function setLayerOpacity(layerId: string, opacity: number): void {
    setLayers((prev) =>
      prev.map((layer) => (layer.id === layerId ? { ...layer, opacity } : layer)),
    );
  }

  /**
   * Raise/lower within the layer's own tier: the neighbouring row of the same
   * kind is the only thing it can swap with, so the tier boundary is immovable
   * and this is a no-op when the layer is already at it.
   */
  function moveLayer(layerId: string, direction: "up" | "down"): void {
    setLayers((prev) => {
      const index = prev.findIndex((layer) => layer.id === layerId);
      const layer = prev[index];
      if (layer === undefined) return prev;
      const step = direction === "up" ? -1 : 1;
      let target = index + step;
      while (target >= 0 && target < prev.length && prev[target].kind !== layer.kind) {
        target += step;
      }
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      next[index] = prev[target];
      next[target] = layer;
      return next;
    });
  }

  /**
   * A COG's extent is read from its own georeferencing — lazily, on the main
   * thread, only when such a layer arrives, so a PNG-only session never loads
   * @cogeotiff/core. The bytes are already in memory, so this is parsing, not
   * fetching. A file that will not parse falls back to the provenance Item's
   * bbox, then to "none"; either way the row's zoom button settles once.
   */
  async function resolveCogExtent(layer: CogLayer): Promise<void> {
    let extent: LayerExtent = "none";
    try {
      const { Tiff } = await import("@cogeotiff/core");
      const bytes = layer.bytes;
      const tiff = await Tiff.create({
        url: new URL("memory://cog"),
        metadata: { size: bytes.byteLength },
        fetch: async (offset: number, length?: number) =>
          bytes.slice(offset, offset + (length ?? bytes.byteLength - offset)) as ArrayBuffer,
      });
      const image = tiff.images[0];
      const bbox = image?.bbox;
      if (image === undefined || bbox === undefined) throw new Error("no image bbox");
      // The image's bbox is in its own CRS, and fitBounds only speaks degrees.
      // Web Mercator converts with plain arithmetic; other projected systems
      // (a S2 tile's UTM, usually) fall back to the provenance Item's bbox,
      // which is already WGS84 and covers the same ground.
      if (image.epsg === 4326) {
        extent = [bbox[0], bbox[1], bbox[2], bbox[3]];
      } else if (image.epsg === 3857) {
        extent = [
          (bbox[0] / 6378137) * (180 / Math.PI),
          ((2 * Math.atan(Math.exp(bbox[1] / 6378137)) - Math.PI / 2) * 180) / Math.PI,
          (bbox[2] / 6378137) * (180 / Math.PI),
          ((2 * Math.atan(Math.exp(bbox[3] / 6378137)) - Math.PI / 2) * 180) / Math.PI,
        ];
      } else {
        extent = layer.item?.bbox ?? "none";
      }
    } catch {
      extent = layer.item?.bbox ?? "none";
    }
    setExtents((prev) => ({ ...prev, [layer.id]: extent }));
  }

  function zoomToLayer(layerId: string): void {
    const extent = extents[layerId];
    if (typeof extent === "string") return;
    zoomNonce.current += 1;
    setZoomRequest({ bbox: extent, nonce: zoomNonce.current });
  }

  /** MapView has moved the camera for a script's fit: the run may continue. */
  function handleFitted(fitRequestId: string): void {
    const runId = fitAcksRef.current.get(fitRequestId);
    if (runId === undefined) return;
    fitAcksRef.current.delete(fitRequestId);
    workerRef.current?.fitDone(runId, fitRequestId);
  }

  return (
    <main className="app">
      <header>
        <h1>Cloud WASM GIS</h1>
        <p className="proposition">
          Sentinel-2 → COG → NDVI, in your browser. No backend, no API key.
          {/* ADR-0020: the app's semver, so a bug report can name the build. */}
          <span className="version" data-testid="app-version">
            v{__APP_VERSION__}
          </span>
        </p>
        <div className="header-links" data-testid="header-links">
          <a href="https://github.com/zhu181/cloud-wasm-gis" target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a
            href="https://github.com/zhu181/cloud-wasm-gis/blob/main/docs/ctx-api.md"
            target="_blank"
            rel="noreferrer"
          >
            API
          </a>
          <details className="references" data-testid="references">
            <summary>References</summary>
            <div className="references-panel">
              {references.map(({ group, links }) => (
                <section key={group}>
                  <p className="references-group">{group}</p>
                  <ul>
                    {links.map(({ label, href }) => (
                      <li key={href}>
                        <a href={href} target="_blank" rel="noreferrer">
                          {label}
                        </a>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          </details>
        </div>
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
          <CodeEditor
            value={code}
            onChange={setCode}
            onRun={() => runScript(code, { kind: "button" })}
            onReady={(api) => {
              editorApiRef.current = api;
            }}
          />
          <Splitter
            orientation="horizontal"
            label="Resize the script editor"
            testId="splitter-editor"
            onDelta={(delta) => {
              const left = leftRef.current;
              // The editor's ceiling is the column's real height minus the
              // fixed chrome (splitter, bar, rail) minus a panel floor — a
              // measured number, not 70vh, which ignores the chrome and lets a
              // short window collapse the panel area to 0px.
              const chrome = left
                ? [
                    ...left.querySelectorAll<HTMLElement>(
                      ".splitter-horizontal, .run-bar, .run-rail",
                    ),
                  ].reduce((sum, element) => sum + element.offsetHeight, 0)
                : 0;
              const available = (left?.clientHeight ?? window.innerHeight) - chrome;
              setEditorHeight((current) =>
                clampEditorHeight(
                  (current ?? left?.querySelector<HTMLElement>(".editor")?.offsetHeight ?? 352) +
                    delta,
                  available,
                ),
              );
            }}
          />
          <RunBar
            running={running}
            elapsedMs={elapsedMs}
            last={lastRun}
            runError={runError}
            sceneCount={items.length}
            layerCount={layers.length}
            logCount={logs.length}
            onRun={() => runScript(code, { kind: "button" })}
            onCancel={() => {
              const runId = runIdRef.current;
              if (runId === null) return;
              workerRef.current?.cancel(runId);
              // The terminal message arrives from the worker; the rail says so
              // immediately, because a cooperative cancel can take a moment.
              setLogs((prev) => [...prev.slice(-199), "cancel requested"]);
            }}
            onSample={() => setCode(OPENEO_SCRIPT)}
            onClear={() => setLogs([])}
            onCopy={() => {
              // Best effort: a clipboard refusal (insecure context) is not worth a dialog.
              void navigator.clipboard.writeText(logs.join("\n")).catch(() => undefined);
            }}
          />
          <RunRail logs={logs} />
          <div className="left-scroll">
            <Explorer
              aoi={bbox}
              running={running}
              onSearch={(params) => {
                setSearch(params);
                runScript(searchScript(params), { kind: "explorer" });
              }}
              next={nextCursor}
              onPage={(params, cursor) => {
                setSearch(params);
                runScript(searchScript(params, cursor), { kind: "explorer" });
              }}
              onOpenEO={(script) => runScript(script, { kind: "explorer" })}
            />
            <JobPanel
              jobs={jobs}
              statuses={jobStatuses}
              tokenState={hasToken ? tokenState : "absent"}
              credits={credits}
              onResume={(job) => setCode(resumeScript(job))}
              onForget={(id) => setJobs(forgetJob(id))}
            />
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
              onDownload={() => exportArtifact(artifactsRef.current.currentSearch())}
            />
            <ProjectPanel
              notice={projectNotice}
              quotaWarn={quotaWarn}
              readOnly={projectReadOnly}
              onExport={exportProject}
              onImport={(file) => void importProject(file)}
            />
            <LayerPanel
              layers={layers}
              onDownload={exportLayer}
              onRemove={removeLayer}
              onToggle={toggleLayer}
              onOpacity={setLayerOpacity}
              onMove={moveLayer}
              extents={extents}
              onZoom={zoomToLayer}
            />
            <CataloguePanel onInsert={(text) => editorApiRef.current?.insertAtCursor(text)} />
            <GalleryPanel
              examples={GALLERY}
              onOpen={(example) => void openGalleryExample(example)}
            />
            <PluginPanel plugins={plugins} onAdd={addPlugin} />
            <LoginPanel
              backend={backend}
              onToken={(token) => {
                tokenRef.current = token;
                setHasToken(true);
                setTokenState("present"); // a fresh paste clears the expired state (#80)
                // The worker is where ctx.openeo runs; a fresh worker (after a
                // plugin timeout) is re-seeded from the client's stored token.
                workerRef.current?.init({
                  accessToken: token,
                  backendUrl: backendRef.current?.backendUrl ?? null,
                });
              }}
            />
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
                aria-label="Draw AOI"
                checked={drawing}
                onChange={(event) => setDrawing(event.target.checked)}
              />{" "}
              <span className="aoi-full">Draw AOI</span>
              <span className="aoi-short">Draw</span>
            </label>
            <label>
              <input
                type="checkbox"
                data-testid="show-aoi"
                aria-label="Show AOI"
                checked={aoiVisible}
                onChange={(event) => setAoiVisible(event.target.checked)}
              />{" "}
              <span className="aoi-full">Show AOI</span>
              <span className="aoi-short">Show</span>
            </label>
            <button
              type="button"
              className="quiet"
              data-testid="clear-aoi"
              aria-label="Clear AOI"
              disabled={bbox === null}
              onClick={() => {
                bboxRef.current = null; // runScript reads the ref, not the state
                setBbox(null);
              }}
            >
              <span className="aoi-full">Clear AOI</span>
              <span className="aoi-short">Clear</span>
            </button>
            <label>
              <span className="basemap-word">Basemap</span>
              <select
                data-testid="basemap"
                aria-label="Basemap"
                value={basemap}
                onChange={(event) => {
                  const next = event.target.value as BasemapId;
                  setBasemap(next);
                  try {
                    localStorage.setItem(BASEMAP_KEY, next);
                  } catch {
                    // Storage is a convenience, not a requirement.
                  }
                }}
              >
                {BASEMAPS.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.label}
                  </option>
                ))}
              </select>
            </label>
            {bbox !== null ? <code>{bbox.map((v) => v.toFixed(3)).join(", ")}</code> : null}
          </div>
          {basemapById(basemap).warning === undefined ? null : (
            <p className="muted datum-warning" data-testid="basemap-warning">
              {basemapById(basemap).warning}
            </p>
          )}
          <MapView
            basemap={basemap}
            drawing={drawing}
            onBbox={handleBbox}
            bbox={bbox}
            aoiVisible={aoiVisible}
            layers={layers}
            zoomRequest={zoomRequest}
            onFitted={handleFitted}
          />
        </div>
      </div>
    </main>
  );
}
