// Main-thread side of the worker boundary (docs/worker-protocol.md §1–§2):
// one long-lived worker, every message collected+transferred via
// collectBuffers, run ids minted here, `layerAdded` acks sent after the map
// mounts a layer.
//
// This layer also owns worker death: a WASI plugin is one synchronous call, so
// a hung plugin can only be stopped by terminating the worker. Main synthesises
// the terminal message the dead worker owed the run and starts a fresh one
// (worker-protocol §2 "Worker death"; ctx-api §10 rule 6).

import { evaluateAi, readConsent } from "../ai/policy.ts";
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
  onWorkerError?(error: Error): void;
}

export interface WorkerClient {
  /** Sends one run; returns the runId used for correlation. */
  run(code: string): string;
  cancel(runId: string): void;
  /** Acknowledges a mounted layer (the worker's addLayer promise resolves). */
  layerAdded(runId: string, layerRequestId: string, layerId: string): void;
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
      events.onWorkerError?.(new Error(event.message || "worker crashed"));
      if (active !== null) kill(worker, active.runId, "PLUGIN_TRAP", "worker crashed");
    });
    handshake(worker);
    return worker;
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
    worker.terminate();
    current = spawn();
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
    if (msg.type === "ai:complete") {
      void answerAi(worker, msg);
      return; // a request, not an event: the run is still awaiting its answer
    }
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
  };

  let current: WorkerLike = spawn();

  /** `ctx.ai.writeTask` (design: docs/design/ai-tools.md §3–§4). The gate runs
   *  here, before any network: main is where origin, proxy and consent live.
   *  The worker decodes whatever comes back — the tool allowlist is its own. */
  const answerAi = async (
    worker: WorkerLike,
    msg: Extract<FromWorker, { type: "ai:complete" }>,
  ): Promise<void> => {
    const origin = typeof location === "undefined" ? "" : location.origin;
    const policy = evaluateAi({ origin, backendUrl, consented: readConsent() });
    if (!policy.allowed) {
      send(worker, {
        type: "ai:refused",
        requestId: msg.requestId,
        reason: policy.reason,
        status: 403,
      });
      return;
    }
    try {
      const res = await fetch(`${backendUrl ?? ""}/api/ai/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: msg.tool, input: msg.input }),
      });
      if (!res.ok) {
        send(worker, {
          type: "ai:refused",
          requestId: msg.requestId,
          reason: res.status === 429 ? "quota" : "upstream",
          status: res.status,
        });
        return;
      }
      const body = (await res.json()) as { envelope?: unknown };
      if (typeof body.envelope !== "string") {
        send(worker, {
          type: "ai:refused",
          requestId: msg.requestId,
          reason: "upstream",
          status: res.status,
        });
        return;
      }
      send(worker, { type: "ai:response", requestId: msg.requestId, envelope: body.envelope });
    } catch {
      send(worker, {
        type: "ai:refused",
        requestId: msg.requestId,
        reason: "unreachable",
        status: 0,
      });
    }
  };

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
