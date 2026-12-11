/// <reference lib="webworker" />
// The worker entry (docs/worker-protocol.md §1–§3): one long-lived worker,
// serial runs (a second run is rejected, not queued), cooperative
// cancellation, runId-correlated terminal messages, dispose at run end.
//
// The bus is exported for unit tests; the real self-wiring happens only
// when this module runs inside a dedicated worker.

import type { ErrorPayload, FromWorker, RunId, StacItem, ToWorker } from "./protocol.ts";
import type { AiAnswer } from "./runner/ai.ts";
import { assembleCtx } from "./runner/ctx.ts";
import { installDoMParserShim } from "./runner/dom.ts";
import { toCtxError } from "./runner/errors.ts";
import { compileScript } from "./runner/sandbox.ts";

export interface WorkerBus {
  handle(msg: ToWorker): void;
}

export interface ActiveRun {
  runId: RunId;
  cancelled: boolean;
  /** layerRequestId → resolver for the pending ctx.map.addLayer promise. */
  layerAcks: Map<string, (layerId: string) => void>;
  /** requestId → resolver for the pending ctx.ai.writeTask promise. */
  aiWaiters: Map<string, (answer: AiAnswer) => void>;
  /** Set once the model answered this run (design/ai-tools.md §5): it is what
   *  the result and layer messages say, never a re-derivation. */
  aiUsed: boolean;
}

/** ADR-0005 normalisation of a run's final output into a result item. */
export function resultItem(runId: RunId, value: unknown): StacItem {
  if (
    value !== null &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "Feature" &&
    typeof (value as { id?: unknown }).id === "string"
  ) {
    return value as StacItem;
  }
  return {
    type: "Feature",
    id: `run-${runId}`,
    collection: "local",
    bbox: [0, 0, 0, 0],
    geometry: null,
    properties: {
      datetime: new Date().toISOString(),
      processed_by: "local",
      output_kind: value === null ? "null" : typeof value,
    },
    assets: {},
  };
}

function openEoResultItem(): StacItem {
  return {
    type: "Feature",
    id: "openeo-connect",
    collection: "openeo",
    bbox: [0, 0, 0, 0],
    geometry: null,
    properties: { datetime: new Date().toISOString(), processed_by: "openeo" },
    assets: {},
  };
}

export function createWorkerBus(post: (msg: FromWorker) => void): WorkerBus {
  let active: ActiveRun | null = null;
  /** Plugins uploaded from the page, kept for this worker's lifetime
   *  (worker-protocol §2 `plugin`). */
  const plugins = new Map<string, ArrayBuffer>();
  /** The pasted openEO token (ADR-0010): kept here, handed to each run's ctx,
   *  never posted, logged or returned to a script. */
  let accessToken: string | null = null;
  let backendUrl: string | null = null;

  const finish = (run: ActiveRun, msg: FromWorker): void => {
    if (active !== run) return; // defensive: terminal message already sent
    active = null;
    post(msg);
  };

  const runScript = async (run: ActiveRun, code: string): Promise<void> => {
    const startedAt = performance.now();
    const stdout: string[] = [];
    try {
      const ctx = assembleCtx({
        runId: run.runId,
        post,
        isCancelled: () => run.cancelled,
        stdout,
        registerLayerAck: (layerRequestId, resolve) => {
          run.layerAcks.set(layerRequestId, resolve);
        },
        registerAiWaiter: (requestId, resolve) => {
          run.aiWaiters.set(requestId, resolve);
        },
        aiUsed: () => run.aiUsed,
        plugins,
        accessToken,
        backendUrl,
      });
      const script = compileScript(code);
      const value = await script(ctx);
      ctx.checkCancel(); // a cancel that landed before the terminal message wins
      finish(run, {
        type: "result",
        runId: run.runId,
        item: resultItem(run.runId, value),
        stdout,
        durationMs: performance.now() - startedAt,
        ...(run.aiUsed ? { aiUsed: true as const } : {}),
      });
    } catch (e) {
      const err = toCtxError(e, "INTERNAL");
      const error: ErrorPayload = {
        code: err.code,
        message: err.message,
        ...(err.hint !== undefined ? { hint: err.hint } : {}),
        ...(err.cause !== undefined
          ? {
              cause:
                typeof err.cause === "string"
                  ? err.cause
                  : err.cause instanceof Error
                    ? err.cause.message
                    : JSON.stringify(err.cause),
            }
          : {}),
      };
      finish(run, { type: "error", runId: run.runId, error });
    }
  };

  return {
    handle(msg) {
      switch (msg.type) {
        case "init":
          accessToken = msg.accessToken;
          backendUrl = msg.backendUrl;
          break;
        case "plugin":
          plugins.set(msg.name, msg.wasm);
          break;
        case "openEOConnect":
          accessToken = msg.token;
          // Script-independent token refresh resolves as an empty result
          // (docs/worker-protocol.md §2).
          post({
            type: "result",
            runId: msg.runId,
            item: openEoResultItem(),
            stdout: [],
            durationMs: 0,
          });
          break;
        case "run": {
          if (active !== null) {
            post({
              type: "error",
              runId: msg.runId,
              error: {
                code: "INTERNAL",
                message: "a run is already active",
                hint: "a run is already active",
              },
            });
            break;
          }
          const run: ActiveRun = {
            runId: msg.runId,
            cancelled: false,
            layerAcks: new Map(),
            aiWaiters: new Map(),
            aiUsed: false,
          };
          active = run;
          void runScript(run, msg.code);
          break;
        }
        case "cancel":
          if (active !== null && active.runId === msg.runId) active.cancelled = true;
          break;
        case "layerAdded": {
          const resolve = active?.layerAcks.get(msg.layerRequestId);
          if (resolve) {
            active?.layerAcks.delete(msg.layerRequestId);
            resolve(msg.layerId);
          }
          break;
        }
        case "ai:response": {
          const resolve = active?.aiWaiters.get(msg.requestId);
          if (resolve) {
            active?.aiWaiters.delete(msg.requestId);
            if (active !== null) active.aiUsed = true; // provenance, set where it is known
            resolve({ envelope: msg.envelope });
          }
          break;
        }
        case "ai:refused": {
          const resolve = active?.aiWaiters.get(msg.requestId);
          if (resolve) {
            active?.aiWaiters.delete(msg.requestId);
            resolve({ reason: msg.reason, status: msg.status });
          }
          break;
        }
      }
    },
  };
}

// A dedicated worker has no DOMParser; the COG decoder needs one for
// GDALMetadata (runner/dom.ts). Installed before any run can touch it.
installDoMParserShim();

// Wiring: only when actually inside a dedicated worker (not under vitest,
// where self is undefined in node and a window in happy-dom).
const inWorker =
  typeof self !== "undefined" && typeof (globalThis as { window?: unknown }).window === "undefined";
if (inWorker) {
  const scope = self as unknown as {
    postMessage(msg: unknown): void;
    onmessage: ((ev: { data: ToWorker }) => void) | null;
  };
  const bus = createWorkerBus((msg) => scope.postMessage(msg));
  scope.onmessage = (ev: { data: ToWorker }) => bus.handle(ev.data);
  scope.postMessage({ type: "ready", protocol: 1 });
}
