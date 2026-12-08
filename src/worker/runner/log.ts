// ctx.log — log fan-out + 10 Hz progress throttle (docs/ctx-api.md §9). The
// log/progress wire messages come from docs/worker-protocol.md §2; `data`
// must be structured-cloneable, so anything else is stringified before send.

import type { LogApi } from "../../editor/ctx.d.ts";
import type { FromWorker, RunId } from "../protocol.ts";

const PROGRESS_MIN_INTERVAL_MS = 100; // 10 Hz

export interface LogRuntime {
  runId: RunId;
  post: (msg: FromWorker) => void;
}

export function createLogApi(rt: LogRuntime): LogApi {
  let lastProgressAt = -Infinity;

  const send = (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: unknown,
  ): void => {
    let payloadData: unknown;
    if (data !== undefined) {
      try {
        structuredClone(data);
        payloadData = data;
      } catch {
        payloadData = JSON.stringify(data, (_key, value: unknown) =>
          typeof value === "bigint" ? value.toString() : value,
        ); // not cloneable — stringify (protocol §2)
      }
    }
    rt.post({
      type: "log",
      runId: rt.runId,
      level,
      message,
      ...(payloadData !== undefined ? { data: payloadData } : {}),
    });
  };

  return {
    debug: (message, data) => send("debug", message, data),
    info: (message, data) => send("info", message, data),
    warn: (message, data) => send("warn", message, data),
    error: (message, data) => send("error", message, data),
    progress(fraction, label) {
      const now = Date.now();
      if (fraction >= 1 || now - lastProgressAt >= PROGRESS_MIN_INTERVAL_MS) {
        lastProgressAt = now;
        rt.post({
          type: "progress",
          runId: rt.runId,
          fraction: Math.min(1, Math.max(0, fraction)),
          ...(label !== undefined ? { label } : {}),
        });
      }
    },
  };
}
