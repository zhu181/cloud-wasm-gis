// The v1 memory budget, counted *total* (#70).
//
// Before #70 the runner compared one allocation against `memoryBudget` — a
// single handle, a single COG. That misses the case the resolution is about:
// several allocations that are each fine and together are not. So the runner
// owns one ledger per run and every allocation the worker retains registers
// here: open raster handles, COG bytes a script holds, tool output, and bytes
// handed to the page as a layer (they stay retained after the transfer, so a
// script that draws six scenes has spent six scenes' worth of tab).
//
// Thresholds are the resolution's numbers (docs/acceptance.md §2, #70):
//   soft 1 GiB — the run warns, names the biggest holder, and may continue;
//   hard 1.5 GiB — the allocation is refused with QUOTA before it happens,
//                  and the worker's OOM message ("worker ran out of memory —
//                  history preserved", #71) is what a real heap death says.
//
// Counting is by *retained* bytes and always pessimistic where a number is not
// observable: a wasm handle counts the decoded f64 band it holds, tool output
// counts what it returns, a layer counts its transferred payload. Under-
// counting is the one failure mode this module must not have.

import { CtxError } from "./errors.ts";

/** The soft line: past this the run warns and keeps going (#70). */
export const SOFT_LIMIT_BYTES = 1024 * 1024 * 1024;
/** The hard line: past this the allocation is refused (#70). */
export const HARD_LIMIT_BYTES = 1536 * 1024 * 1024;

/** Per-allocation cap for `ctx.run.tool` output (#77, unchanged by #70 —
 *  a single tool's stdout may not become the whole tab's problem). */
export const TOOL_OUTPUT_CAP_BYTES = 256 * 1024 * 1024;

const MiB = 1024 * 1024;

/** Human units for the messages: MiB below a GiB, GiB above. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * MiB) return `${(bytes / 1024 / MiB).toFixed(2)} GiB`;
  return `${(bytes / MiB).toFixed(0)} MiB`;
}

export interface LedgerEntry {
  /** What holds the bytes, for the message ("raster handle", "layer", …). */
  label: string;
  bytes: number;
}

export interface BudgetReport {
  total: number;
  /** The highest total this ledger ever reached (#70 reports it at run end). */
  peak: number;
  softLimit: number;
  hardLimit: number;
  /** Largest first — the eviction hint names what to drop. */
  entries: LedgerEntry[];
}

export interface BudgetOptions {
  softLimit?: number;
  hardLimit?: number;
  /** Called once, the first time the ledger crosses the soft line. */
  onSoftWarn?: (report: BudgetReport) => void;
}

export interface BudgetLedger {
  /** Bytes retained right now. */
  readonly total: number;
  /** The highest total this run reached. */
  readonly peak: number;
  /** Ask to retain `bytes` under `label`. Returns the release function; calling
   *  it more than once is safe and releases only once. Throws QUOTA past the
   *  hard line, before anything is allocated. */
  reserve(label: string, bytes: number): () => void;
  /** The current report, largest holder first. */
  report(): BudgetReport;
  /** True once the soft line has been crossed in this run. */
  readonly warned: boolean;
}

export function createBudgetLedger(options: BudgetOptions = {}): BudgetLedger {
  const softLimit = options.softLimit ?? SOFT_LIMIT_BYTES;
  const hardLimit = options.hardLimit ?? HARD_LIMIT_BYTES;
  const live = new Map<number, LedgerEntry>();
  let nextId = 0;
  let total = 0;
  let peak = 0;
  let warned = false;

  const report = (): BudgetReport => ({
    total,
    peak,
    softLimit,
    hardLimit,
    entries: [...live.values()].sort((a, b) => b.bytes - a.bytes),
  });

  return {
    get total() {
      return total;
    },
    get peak() {
      return peak;
    },
    get warned() {
      return warned;
    },
    report,
    reserve(label, bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) {
        throw new CtxError(`budget: ${label} has no size to count`, {
          code: "INTERNAL",
        });
      }
      const projected = total + bytes;
      if (projected > hardLimit) {
        const biggest = report().entries[0];
        throw new CtxError(
          `memory budget exceeded: ${label} is ${formatBytes(bytes)}, which would take the run to ` +
            `${formatBytes(projected)} — over the ${formatBytes(hardLimit)} hard limit`,
          {
            code: "QUOTA",
            hint:
              (biggest === undefined
                ? ""
                : `${biggest.label} holds ${formatBytes(biggest.bytes)}; `) +
              "dispose handles you are done with, draw fewer layers, or read a smaller window",
          },
        );
      }
      const id = nextId++;
      live.set(id, { label, bytes });
      total = projected;
      if (total > peak) peak = total;
      if (!warned && total > softLimit) {
        warned = true;
        options.onSoftWarn?.(report());
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (live.delete(id)) total -= bytes;
      };
    },
  };
}
