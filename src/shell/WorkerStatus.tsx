// The worker status panel: what the long-lived worker is doing right now.
// Every field here already exists in memory (client.ts / App.tsx); the panel
// exists because a 164 s openEO job used to look exactly like a hang.

import { Panel } from "./Panel.tsx";
import { useElapsed } from "./useElapsed.ts";

export type WorkerPhase = "booting" | "ready" | "running" | "died";

export interface WorkerStatusFacts {
  phase: WorkerPhase;
  /** Handshake protocol version from the worker's `ready`. */
  protocol: number | null;
  /** Spawn → `ready`, wall clock. Null while booting or after a death. */
  bootMs: number | null;
  /** The run in flight, if any. */
  runId: string | null;
  /** Epoch ms when the current run started. */
  startedAt: number | null;
}

export interface WorkerStatusProps extends WorkerStatusFacts {
  plugins: number;
  /** Token *presence* only — the value never leaves the parent's memory. */
  tokenPresent: boolean;
  backendUrl: string | null;
  /** Plugin wall-clock budget, for the "30 s" caption. */
  budgetMs: number;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export function WorkerStatus(props: WorkerStatusProps) {
  const { phase, protocol, bootMs, runId, startedAt, plugins, tokenPresent, backendUrl, budgetMs } =
    props;
  const elapsed = useElapsed(phase === "running", startedAt);

  return (
    <Panel title="Worker" testId="worker-status">
      <dl className="facts" data-phase={phase}>
        <dt>State</dt>
        <dd data-testid="worker-phase" data-phase={phase}>
          {phase === "booting"
            ? "Booting — loading the wasm kernel"
            : phase === "ready"
              ? "Ready"
              : phase === "running"
                ? `Running ${elapsed === null ? "" : seconds(elapsed)}`
                : "Died — a fresh worker will spawn on the next run"}
        </dd>
        <dt>Protocol</dt>
        <dd>{protocol === null ? "—" : `v${protocol}`}</dd>
        <dt>Kernel boot</dt>
        <dd>{bootMs === null ? "—" : seconds(bootMs)}</dd>
        <dt>Current run</dt>
        <dd data-testid="worker-run">{runId === null ? "none" : runId.slice(0, 8)}</dd>
        <dt>Plugins</dt>
        <dd>{plugins}</dd>
        <dt>Token</dt>
        <dd data-testid="worker-token">{tokenPresent ? "in memory" : "not set"}</dd>
        <dt>Proxy</dt>
        <dd>{backendUrl === null ? "direct" : backendUrl === "" ? "same-origin" : backendUrl}</dd>
        <dt>Plugin budget</dt>
        <dd>{`${Math.round(budgetMs / 1000)} s per run`}</dd>
      </dl>
    </Panel>
  );
}
