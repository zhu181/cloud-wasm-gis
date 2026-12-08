// Main-thread side of the worker boundary (docs/worker-protocol.md §1–§2):
// one long-lived worker, every message collected+transferred via
// collectBuffers, run ids minted here, `layerAdded` acks sent after the map
// mounts a layer.

import { collectBuffers } from "./protocol.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";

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
  init(accessToken: string | null): void;
  terminate(): void;
}

export function createWorkerClient(events: WorkerClientEvents): WorkerClient {
  const worker = new Worker(new URL("./script-worker.ts", import.meta.url), { type: "module" });

  worker.addEventListener("message", (event: MessageEvent<FromWorker>) => {
    events.onMessage(event.data);
  });
  worker.addEventListener("error", (event) => {
    events.onWorkerError?.(new Error(event.message || "worker crashed"));
  });

  const send = (msg: ToWorker): void => {
    const buffers = collectBuffers(msg);
    if (buffers.length > 0) worker.postMessage(msg, buffers);
    else worker.postMessage(msg);
  };

  return {
    run(code) {
      const runId = crypto.randomUUID();
      send({ type: "run", runId, code });
      return runId;
    },
    cancel(runId) {
      send({ type: "cancel", runId });
    },
    layerAdded(runId, layerRequestId, layerId) {
      send({ type: "layerAdded", runId, layerRequestId, layerId });
    },
    init(accessToken) {
      send({ type: "init", accessToken });
    },
    terminate() {
      worker.terminate();
    },
  };
}
