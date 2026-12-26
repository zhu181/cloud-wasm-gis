// The Run bar: the one place a run is started, watched, and read out. It used
// to be a toolbar buried in the scrolling column, so on a laptop the button
// that starts a four-minute job had already scrolled out of sight.

import { runStatusText, type RunResult } from "./run-status.ts";

export interface RunBarProps {
  running: boolean;
  elapsedMs: number | null;
  last: RunResult | null;
  runError: string | null;
  sceneCount: number;
  layerCount: number;
  logCount: number;
  onRun: () => void;
  /** Cooperative cancel of the run in flight (#71); the worker escalates to a
   *  terminate when a plugin `_start` is holding it. */
  onCancel: () => void;
  onSample: () => void;
  onClear: () => void;
  onCopy: () => void;
}

export function RunBar(props: RunBarProps) {
  const { running, runError, logCount, onRun, onCancel, onSample, onClear, onCopy } = props;
  const snapshot = {
    running,
    elapsedMs: props.elapsedMs,
    last: props.last,
    sceneCount: props.sceneCount,
    layerCount: props.layerCount,
  };
  // Two texts from one function: the visible one ticks, the announced one does
  // not. A live region that changes twice a second is noise, not information;
  // announce the phase change, show the clock.
  const visible = runStatusText(snapshot);
  const announced = runStatusText({ ...snapshot, elapsedMs: null });

  return (
    <div className="run-bar">
      <button
        type="button"
        className="primary bar-action"
        data-testid="run-button"
        disabled={running}
        onClick={onRun}
      >
        {running ? "Running…" : "Run script"}
      </button>
      <button
        type="button"
        className="quiet bar-action"
        data-testid="cancel-button"
        disabled={!running}
        onClick={onCancel}
      >
        Cancel
      </button>
      <button
        type="button"
        className="quiet"
        data-testid="load-openeo-sample"
        disabled={running}
        onClick={onSample}
      >
        openEO sample
      </button>
      <span className="run-status" aria-hidden="true">
        {visible}
      </span>
      <span className="run-bar-tools">
        <button
          type="button"
          className="quiet bar-action"
          data-testid="copy-logs"
          disabled={logCount === 0}
          onClick={onCopy}
        >
          Copy
        </button>
        <button
          type="button"
          className="quiet bar-action"
          disabled={logCount === 0}
          data-testid="clear-logs"
          onClick={onClear}
        >
          Clear
        </button>
      </span>
      <span className="sr-only" role="status" aria-atomic="true">
        {announced}
      </span>
      {runError !== null ? (
        <p className="error" data-testid="run-error" role="alert">
          {runError}
        </p>
      ) : null}
    </div>
  );
}
