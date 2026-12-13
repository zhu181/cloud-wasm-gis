// ctx.log — log fan-out + 10 Hz progress throttle (docs/ctx-api.md §9). The
// log/progress wire messages come from docs/worker-protocol.md §2. `data` is
// normalised to JSON-safe values first: buffers and views become plain number
// arrays, because the post transfers (and detaches) every ArrayBuffer it finds.

import type { LogApi } from "../../editor/ctx.d.ts";
import type { FromWorker, RunId } from "../protocol.ts";

const PROGRESS_MIN_INTERVAL_MS = 100; // 10 Hz

export interface LogRuntime {
  runId: RunId;
  post: (msg: FromWorker) => void;
}

/**
 * Copies buffers and views into plain number arrays, recursively. Everything
 * else that structuredClone accepts is left alone; cycles are preserved.
 */
function toJsonSafe(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (value instanceof DataView) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return Array.from(bytes);
  }
  if (ArrayBuffer.isView(value)) {
    return Array.from(value as unknown as ArrayLike<number>);
  }
  if (typeof value !== "object" || value === null) return value;
  const known = seen.get(value);
  if (known !== undefined) return known;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(toJsonSafe(item, seen));
    return copy;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = toJsonSafe(item, seen);
  return copy;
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
      const normalised = toJsonSafe(data);
      try {
        structuredClone(normalised);
        payloadData = normalised;
      } catch {
        payloadData = JSON.stringify(normalised, (_key, value: unknown) =>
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
