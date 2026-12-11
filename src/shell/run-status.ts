// The Run bar's sentence. Pure, and unit-tested (tests/run-status.test.ts),
// because this string is what a screen reader announces: it should say what
// happened and what it cost, in that order, and never a bare "done".

export type RunOutcome = "ok" | "error" | "cancelled";

export interface RunResult {
  status: RunOutcome;
  /** Wall clock of the run that produced this result. */
  ms: number;
}

export interface RunSnapshot {
  running: boolean;
  /** Live elapsed time while a run is in flight; null when idle. */
  elapsedMs: number | null;
  /** How the previous run settled, if any. */
  last: RunResult | null;
  sceneCount: number;
  layerCount: number;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function runStatusText(snapshot: RunSnapshot): string {
  const { running, elapsedMs, last, sceneCount, layerCount } = snapshot;
  if (running) return elapsedMs === null ? "Running…" : `Running — ${seconds(elapsedMs)}`;
  if (last === null) return "Idle — nothing has run yet";
  if (last.status === "error") return `Failed after ${seconds(last.ms)}`;
  if (last.status === "cancelled") return `Cancelled after ${seconds(last.ms)}`;
  return `Done in ${seconds(last.ms)} — ${counted(sceneCount, "scene", "scenes")}, ${counted(
    layerCount,
    "layer",
    "layers",
  )}`;
}
