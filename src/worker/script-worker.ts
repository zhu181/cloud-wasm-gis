/// <reference lib="webworker" />
// The worker entry (docs/worker-protocol.md §1–§3): one long-lived worker,
// serial runs (a second run is rejected, not queued), cooperative
// cancellation, runId-correlated terminal messages, dispose at run end.
//
// The bus is exported for unit tests; the real self-wiring happens only
// when this module runs inside a dedicated worker.

import { collectBuffers } from "./protocol.ts";
import type { ErrorPayload, FromWorker, RunId, StacItem, ToWorker } from "./protocol.ts";
import { type BudgetLedger, formatBytes } from "./runner/budget.ts";
import { assembleCtx } from "./runner/ctx.ts";
import { createLogApi } from "./runner/log.ts";
import { installDoMParserShim } from "./runner/dom.ts";
import { CtxError, toCtxError } from "./runner/errors.ts";
import { compileScript } from "./runner/sandbox.ts";

export interface WorkerBus {
  handle(msg: ToWorker): void;
}

/** The page-facing post, with the transfer list when the message has buffers.
 *  Not every message carries one (`progress`, `log`, `result`, …), so the
 *  second argument is optional by design. */
export type WorkerPost = (msg: FromWorker, transfer?: Transferable[]) => void;

export interface ActiveRun {
  runId: RunId;
  cancelled: boolean;
  /** layerRequestId → the pending ctx.map.addLayer promise's settle pair. */
  layerAcks: Map<string, AckSettlers<string>>;
  /** fitRequestId → the pending ctx.map.fit promise's settle pair. */
  fitAcks: Map<string, AckSettlers<void>>;
}

/** What the bus keeps for one un-acked `layer`/`fit` request: the promise must
 *  settle when the run ends (worker-protocol §2: "or the run ends"), not only
 *  when main acks it — a script awaiting a layer the map never mounted would
 *  otherwise leave a promise pending for the worker's lifetime. */
export interface AckSettlers<T> {
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/** wasm guest failures that mean the instance is out of memory rather than the
 *  script being wrong (#71). The kernel's own budget (ctx-api §9) throws QUOTA
 *  with its own message; these are the cases it cannot pre-empt — a guest that
 *  traps inside `WebAssembly.Memory.grow`, or one the browser OOM-killed. */
const OOM_PATTERN =
  /out of memory|memory access out of bounds|Cannot allocate wasm memory|Array buffer allocation failed|RuntimeError: unreachable/i;

export const OOM_MESSAGE = "worker ran out of memory — history preserved";

/** The #71 OOM contract: the explicit message a run reports when the wasm heap
 *  is exhausted, and the flag that tells main to replace the worker. */
export function oomError(cause: unknown): ErrorPayload {
  return {
    code: "QUOTA",
    message: OOM_MESSAGE,
    hint: "the worker is being replaced; layers already on the map stay, re-run the script for anything it had not finished",
    ...(cause instanceof Error ? { cause: cause.message } : {}),
    oom: true,
  };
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

export function createWorkerBus(postToPage: WorkerPost): WorkerBus {
  let active: ActiveRun | null = null;
  /** Plugins uploaded from the page, kept for this worker's lifetime
   *  (worker-protocol §2 `plugin`). */
  const plugins = new Map<string, ArrayBuffer>();
  /** The pasted openEO token (ADR-0010): kept here, handed to each run's ctx,
   *  never posted, logged or returned to a script. */
  let accessToken: string | null = null;
  let backendUrl: string | null = null;

  /** The same walk the main thread uses (docs/worker-protocol.md §2): every
   *  ArrayBuffer in an outgoing message is transferred, never cloned, and a
   *  typed-array view at the boundary throws here exactly as it does there. */
  const post = (msg: FromWorker): void => {
    const buffers = collectBuffers(msg);
    if (buffers.length > 0) postToPage(msg, buffers);
    else postToPage(msg);
  };

  const finish = (run: ActiveRun, msg: FromWorker): void => {
    if (active !== run) return; // defensive: terminal message already sent
    active = null;
    // §2 "or the run ends": nothing will ack these now.
    rejectPending(run);
    post(msg);
  };

  /** Rejects every pending `layer`/`fit` ack with CANCELED (ctx-api §7:
   *  committed layers stay, requests the map never answered do not hang). */
  function rejectPending(run: ActiveRun): void {
    const reason = new CtxError("the run was cancelled", {
      code: "CANCELED",
      hint: "the layer request was not acknowledged before the run ended",
    });
    for (const ack of run.layerAcks.values()) ack.reject(reason);
    for (const ack of run.fitAcks.values()) ack.reject(reason);
    run.layerAcks.clear();
    run.fitAcks.clear();
  }

  // #70: the peak a run reached goes into its console as a log line, so the
  // budget is visible in the record without a protocol change. Silent when the
  // run never reserved anything (most do not).
  const reportBudget = (ledger: BudgetLedger, run: ActiveRun, once: { done: boolean }): void => {
    if (once.done || ledger.peak === 0) return;
    once.done = true;
    const report = ledger.report();
    createLogApi({ runId: run.runId, post }).info(
      `memory: peak ${formatBytes(report.peak)} retained this run`,
      {
        kind: "memory-peak",
        peak: report.peak,
        softLimit: report.softLimit,
        hardLimit: report.hardLimit,
        warned: ledger.warned,
      },
    );
  };

  const runScript = async (run: ActiveRun, code: string): Promise<void> => {
    const startedAt = performance.now();
    const stdout: string[] = [];
    let dispose: (() => void) | null = null;
    let budget: BudgetLedger | null = null;
    const reportOnce = { done: false };
    try {
      const assembly = assembleCtx({
        runId: run.runId,
        post,
        isCancelled: () => run.cancelled,
        stdout,
        registerLayerAck: (layerRequestId, resolve, reject) => {
          run.layerAcks.set(layerRequestId, { resolve, reject });
        },
        registerFitAck: (fitRequestId, resolve, reject) => {
          run.fitAcks.set(fitRequestId, { resolve, reject });
        },
        plugins,
        accessToken,
        backendUrl,
        code,
      });
      dispose = () => assembly.dispose();
      budget = assembly.budget;
      const ctx = assembly.ctx;
      const script = compileScript(code);
      const value = await script(ctx);
      ctx.checkCancel(); // a cancel that landed before the terminal message wins
      reportBudget(budget, run, reportOnce);
      finish(run, {
        type: "result",
        runId: run.runId,
        item: resultItem(run.runId, value),
        stdout,
        durationMs: performance.now() - startedAt,
      });
    } catch (e) {
      // #71: an out-of-memory guest gets the explicit message (and main
      // replaces the worker); everything else keeps its own code.
      if (e instanceof Error && OOM_PATTERN.test(e.message)) {
        finish(run, { type: "error", runId: run.runId, error: oomError(e) });
        return;
      }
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
    } finally {
      // §9/§10 rule 5: raster handles the script left open are freed here, so a
      // long-lived worker does not accumulate wasm memory across runs.
      dispose?.();
      // A run that ended in an error never reached reportBudget above.
      if (budget !== null) reportBudget(budget, run, reportOnce);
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
            fitAcks: new Map(),
          };
          active = run;
          void runScript(run, msg.code);
          break;
        }
        case "cancel":
          if (active !== null && active.runId === msg.runId) {
            active.cancelled = true;
            // §2: pending, un-acked requests reject with CANCELED now, so a
            // script parked on `await ctx.map.addLayer(...)` resumes (into
            // checkCancel) instead of waiting for an ack that will not come.
            rejectPending(active);
          }
          break;
        case "layerAdded": {
          const ack = active?.layerAcks.get(msg.layerRequestId);
          if (ack) {
            active?.layerAcks.delete(msg.layerRequestId);
            ack.resolve(msg.layerId);
          }
          break;
        }
        case "fitDone": {
          const ack = active?.fitAcks.get(msg.fitRequestId);
          if (ack) {
            active?.fitAcks.delete(msg.fitRequestId);
            ack.resolve();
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
    postMessage(msg: unknown, transfer?: Transferable[]): void;
    onmessage: ((ev: { data: ToWorker }) => void) | null;
  };
  const bus = createWorkerBus((msg, transfer) =>
    transfer ? scope.postMessage(msg, transfer) : scope.postMessage(msg),
  );
  scope.onmessage = (ev: { data: ToWorker }) => bus.handle(ev.data);
  scope.postMessage({ type: "ready", protocol: 1 });
}
