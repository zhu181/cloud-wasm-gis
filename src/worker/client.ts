// Main-thread side of the worker boundary (docs/worker-protocol.md §1–§2):
// one long-lived worker, every message collected+transferred via
// collectBuffers, run ids minted here, `layerAdded` acks sent after the map
// mounts a layer and `fitDone` acks sent after the map has moved.
//
// This layer also owns worker death: a WASI plugin is one synchronous call, so
// a hung plugin can only be stopped by terminating the worker. Main synthesises
// the terminal message the dead worker owed the run and starts a fresh one
// (worker-protocol §2 "Worker death"; ctx-api §10 rule 6).

import { collectBuffers } from "./protocol.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";

/** Wall-clock budget for one plugin `_start` (worker-protocol §2). A script
 *  that awaits `ctx.plugin.run` cannot be interrupted any other way. */
export const PLUGIN_BUDGET_MS = 30_000;

/** The slice of `Worker` this layer uses, so tests can drive it without a
 *  real worker thread. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<FromWorker>) => void): void;
  addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
  terminate(): void;
}

export interface WorkerClientDeps {
  /** Defaults to the real module worker; tests substitute a fake. */
  spawn?: () => WorkerLike;
  /** Watchdog length for one plugin `_start`; defaults to PLUGIN_BUDGET_MS. */
  budgetMs?: number;
}

export interface WorkerClientEvents {
  onMessage(msg: FromWorker): void;
  /** The worker died (a crash, or an OOM reported in `error`). `runActive`
   *  says whether a run was in flight: an idle death costs nothing but the
   *  wasm reload, so main only reports it instead of blaming the run (#71). */
  onWorkerError?(error: Error, info: { runActive: boolean }): void;
}

export interface WorkerClient {
  /** Sends one run; returns the runId used for correlation. */
  run(code: string): string;
  cancel(runId: string): void;
  /** Acknowledges a mounted layer (the worker's addLayer promise resolves). */
  layerAdded(runId: string, layerRequestId: string, layerId: string): void;
  /** Acknowledges a moved viewport (the worker's ctx.map.fit promise resolves). */
  fitDone(runId: string, fitRequestId: string): void;
  /** Seeds a (re)spawned worker: the token and the optional backend URL.
   *  Both are replayed from main's memory after a worker replacement. */
  init(config: { accessToken: string | null; backendUrl: string | null }): void;
  /** Uploads a plugin for `ctx.plugin.run`; re-sent after a worker restart. */
  addPlugin(name: string, wasm: ArrayBuffer): void;
  terminate(): void;
}

interface ActiveRun {
  runId: string;
  /** Set by `pluginStarted`; the only case where cancel must escalate. */
  pluginRunning: boolean;
  watchdog: ReturnType<typeof setTimeout> | null;
}

export function createWorkerClient(
  events: WorkerClientEvents,
  deps: WorkerClientDeps = {},
): WorkerClient {
  const budgetMs = deps.budgetMs ?? PLUGIN_BUDGET_MS;
  let accessToken: string | null = null;
  let backendUrl: string | null = null;
  let active: ActiveRun | null = null;
  // Kept main-side too: the worker loses its copies when it is replaced.
  const plugins = new Map<string, ArrayBuffer>();

  const send = (worker: WorkerLike, msg: ToWorker): void => {
    const buffers = collectBuffers(msg);
    if (buffers.length > 0) worker.postMessage(msg, buffers);
    else worker.postMessage(msg);
  };

  const handshake = (worker: WorkerLike): void => {
    for (const [name, wasm] of plugins) {
      // A copy: transferring the stored buffer would detach the one we keep
      // for the next respawn.
      send(worker, { type: "plugin", name, wasm: wasm.slice(0) });
    }
    send(worker, { type: "init", accessToken, backendUrl });
  };

  const spawn = (): WorkerLike => {
    const worker: WorkerLike =
      deps.spawn?.() ??
      (new Worker(new URL("./script-worker.ts", import.meta.url), {
        type: "module",
      }) as unknown as WorkerLike);
    worker.addEventListener("message", (event) => {
      handle(worker, event.data);
    });
    worker.addEventListener("error", (event) => {
      if (worker !== current) return; // a stale worker's last gasp
      const runActive = active !== null;
      events.onWorkerError?.(new Error(event.message || "worker crashed"), { runActive });
      if (runActive) {
        kill(
          worker,
          active!.runId,
          "PLUGIN_TRAP",
          "worker crashed — layers already on the map stay; re-run your script for anything it had not finished",
        );
        return;
      }
      // Idle death (#71): a dead worker would make the next Run hang forever,
      // so it is replaced here, before anyone notices. Nothing to report as a
      // run failure — `onWorkerError` above already told the page.
      replace(worker);
    });
    handshake(worker);
    return worker;
  };

  /** Terminates a worker and starts its successor, replaying the handshake. */
  const replace = (worker: WorkerLike): void => {
    worker.terminate();
    current = spawn();
  };

  const disarm = (run: ActiveRun): void => {
    if (run.watchdog !== null) clearTimeout(run.watchdog);
    run.watchdog = null;
  };

  /** Terminates the worker, reports the run's death, starts a fresh one. */
  const kill = (
    worker: WorkerLike,
    runId: string,
    code: "PLUGIN_TRAP" | "CANCELED",
    message: string,
  ): void => {
    if (active === null || active.runId !== runId) return;
    disarm(active);
    active = null;
    replace(worker);
    events.onMessage({
      type: "error",
      runId,
      error: {
        code,
        message,
        hint: "the worker was replaced; the wasm kernel reloads on the next run",
      },
    });
  };

  const handle = (worker: WorkerLike, msg: FromWorker): void => {
    if (worker !== current) return; // a message from a replaced worker
    if (msg.type === "pluginStarted" && active !== null && active.runId === msg.runId) {
      active.pluginRunning = true;
      active.watchdog = setTimeout(() => {
        kill(
          worker,
          msg.runId,
          "PLUGIN_TRAP",
          `plugin "${msg.tool}" exceeded its ${budgetMs / 1000} s budget`,
        );
      }, budgetMs);
    }
    if (msg.type === "result" || msg.type === "error") {
      if (active !== null && active.runId === msg.runId) {
        disarm(active);
        active = null;
      }
    }
    events.onMessage(msg);
    // An OOM leaves the guest instance unusable (ctx-api §10 rule 6): the
    // worker reports it with `oom`, and main replaces it after the page has
    // the error — the run's history and the map's layers survive the swap.
    if (msg.type === "error" && msg.error.oom === true) replace(worker);
  };

  let current: WorkerLike = spawn();

  return {
    run(code) {
      const runId = crypto.randomUUID();
      active = { runId, pluginRunning: false, watchdog: null };
      send(current, { type: "run", runId, code });
      return runId;
    },
    cancel(runId) {
      if (active !== null && active.runId === runId && active.pluginRunning) {
        // Cooperative cancel cannot reach a running `_start`.
        kill(current, runId, "CANCELED", "the run was cancelled");
        return;
      }
      send(current, { type: "cancel", runId });
    },
    layerAdded(runId, layerRequestId, layerId) {
      send(current, { type: "layerAdded", runId, layerRequestId, layerId });
    },
    fitDone(runId, fitRequestId) {
      send(current, { type: "fitDone", runId, fitRequestId });
    },
    init({ accessToken: token, backendUrl: proxy }) {
      accessToken = token;
      backendUrl = proxy;
      send(current, { type: "init", accessToken, backendUrl });
    },
    addPlugin(name, wasm) {
      plugins.set(name, wasm);
      send(current, { type: "plugin", name, wasm: wasm.slice(0) });
    },
    terminate() {
      if (active !== null) disarm(active);
      active = null;
      current.terminate();
    },
  };
}
