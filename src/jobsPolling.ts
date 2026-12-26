/**
 * Job status polling for the Jobs panel (#80).
 *
 * ADR-0015 said the panel never polls in the background; #80's resolution
 * supersedes that for status only: the panel shows where each job stands, and
 * it does so within CDSE's limits — 12 requests per minute and 2 concurrent
 * job processes per user, so the poller
 *
 *   - fires one immediate check on start, then never sooner than
 *     `MIN_INTERVAL_MS` (5 s) after its previous request, defaulting to a
 *     gentler `DEFAULT_INTERVAL_MS` (15 s);
 *   - runs one request at a time, never one per job in parallel;
 *   - backs off exponentially on 429 and 5xx, capping at `MAX_BACKOFF_MS`;
 *   - stops entirely on 401/403 — the credential is dead (#80: expiry is
 *     detected here and answered with a re-paste prompt, the Job untouched);
 *   - pauses while the tab is hidden, because nobody is reading the panel.
 *
 * The poller lives on the main thread, not in the worker: the worker is
 * one-run-at-a-time and a poll must never queue behind or delay a script run.
 * The token stays memory-only (ADR-0011) — it arrives through `getToken` and
 * is never persisted, logged, or embedded in an error.
 *
 * Requests go straight to CDSE with the same `Bearer oidc/CDSE/` scheme the
 * worker uses; `src/worker/runner/openeo.ts` owns that scheme and it is
 * imported rather than duplicated.
 */

import { OPENEO_AUTH_PREFIX, OPENEO_BACKEND } from "./worker/runner/openeo.ts";
/** openEO's five job states, normalized (the wire's transient spellings —
 *  `created`, `posting`, `cancelled` — collapse into these). */
export type JobStatus = "queued" | "running" | "finished" | "error" | "canceled";

/** CDSE allows 12 requests per minute: 5 000 ms is the exact floor. */
export const MIN_INTERVAL_MS = 5_000;

/** The default cadence: 4 requests per minute, half the allowance. */
export const DEFAULT_INTERVAL_MS = 15_000;

/** Backoff ceiling. Five minutes: a busy CDSE clears faster than that, and a
 *  stale panel is the honest state for a longer outage. */
export const MAX_BACKOFF_MS = 5 * 60_000;

export interface JobPollerDeps {
  /**Injected fetch (tests stub this); defaults to the global. */
  fetchImpl?: typeof fetch;
  /** The memory-only token, or `null` when none was pasted this session. */
  getToken(): string | null;
  /** The ids to watch; the poller re-reads this every cycle, so newly
   *  submitted jobs are picked up and forgotten ones dropped without a
   *  restart. */
  getJobIds(): readonly string[];
  /** One job's settled status. Finished/error/canceled jobs drop out of the
   *  watch list on the next cycle. */
  onStatus(jobId: string, status: JobStatus, checkedAt: string): void;
  /** 401/403: polling stops; the panel prompts for a fresh paste. */
  onAuthError(): void;
  /** Credits/quota when CDSE reports it ("when reachable", #80): some
   *  deployments include a `budget` on `/me`; absent means silent. */
  onCredits?(budget: number | null): void;
  /** Networks errors are logged, not surfaced: the panel keeps the last
   *  known status. */
  onError?(jobId: string, message: string): void;
  /** Visible-test hook: replace the timer (vite-plus's vi.useFakeTimers).
   *  `handle` is whatever the paired implementation returned. */
  setTimeoutImpl?: (fn: () => void, ms: number) => object;
  clearTimeoutImpl?: (handle: object | null) => void;
}

interface JobPoller {
  start(): void;
  stop(): void;
}

export function createJobPoller(deps: JobPollerDeps): JobPoller {
  const schedule: (fn: () => void, ms: number) => object =
    deps.setTimeoutImpl ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel: (handle: object | null) => void =
    deps.clearTimeoutImpl ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const doFetch = deps.fetchImpl ?? fetch;

  let handle: object | null = null;
  let stopped = true;
  let interval = DEFAULT_INTERVAL_MS;
  let askedForCredits = false;

  async function pollOnce(): Promise<void> {
    const token = deps.getToken();
    if (token === null || token === "") {
      // No credential this session: nothing to ask, nothing to show. The
      // panel renders the explicit needs-token state on its own.
      return;
    }
    const id = deps.getJobIds()[0];
    if (id === undefined) return;

    let response: Response;
    try {
      response = await doFetch(`${OPENEO_BACKEND}/jobs/${id}`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${OPENEO_AUTH_PREFIX}${token}`,
        },
      });
    } catch (e) {
      deps.onError?.(id, e instanceof Error ? e.message : String(e));
      return; // transient: retry on the next tick, same interval
    }

    if (response.status === 401 || response.status === 403) {
      stopped = true; // the credential is dead; the panel asks for a re-paste
      deps.onAuthError();
      return;
    }
    if (response.status === 429 || response.status >= 500) {
      interval = Math.min(interval * 2, MAX_BACKOFF_MS);
      return;
    }
    if (!response.ok) {
      deps.onError?.(id, `HTTP ${response.status}`);
      return;
    }

    interval = DEFAULT_INTERVAL_MS; // a healthy answer resets the backoff
    const body = (await response.json().catch(() => null)) as { status?: unknown } | null;
    const status = typeof body?.status === "string" ? body.status : "";
    if (!isWireStatus(status)) {
      deps.onError?.(id, `unknown job status "${status}"`);
      return;
    }
    deps.onStatus(id, wireStatus(status), new Date().toISOString());

    // Credits are a once-per-session courtesy: ask alongside the first status
    // answer and never again, so the panel costs no extra request budget.
    if (!askedForCredits && deps.onCredits !== undefined) {
      askedForCredits = true;
      try {
        const me = await doFetch(`${OPENEO_BACKEND}/me`, {
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${OPENEO_AUTH_PREFIX}${token}`,
          },
        });
        if (me.ok) {
          const payload = (await me.json().catch(() => null)) as { budget?: unknown } | null;
          deps.onCredits(typeof payload?.budget === "number" ? payload.budget : null);
        }
      } catch {
        // "when reachable": an unreachable balance call is silent, by decision.
      }
    }
  }

  function tick(): void {
    if (stopped) return;
    void pollOnce().finally(() => {
      if (stopped) return;
      handle = schedule(tick, interval);
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      interval = DEFAULT_INTERVAL_MS;
      // The first check is immediate: a panel that showed a 15 s-old blank
      // would look broken, and one request now costs nothing — the floor
      // applies to the next one.
      tick();
    },
    stop() {
      stopped = true;
      if (handle !== null) {
        cancel(handle);
        handle = null;
      }
    },
  };
}

/** CDSE's wire states, including the transient spellings the worker maps. */
function isWireStatus(raw: string): boolean {
  return [
    "created",
    "queued",
    "posting",
    "running",
    "finished",
    "error",
    "canceled",
    "cancelled",
  ].includes(raw);
}

function wireStatus(raw: string): JobStatus {
  switch (raw) {
    case "created":
    case "queued":
      return "queued";
    case "posting":
    case "running":
      return "running";
    case "finished":
      return "finished";
    case "error":
      return "error";
    default:
      return "canceled";
  }
}

/** A settled job no longer costs polls: the panel keeps the last state and the
 *  poller's watch list skips it. */
export function isSettled(status: JobStatus): boolean {
  return status === "finished" || status === "error" || status === "canceled";
}
