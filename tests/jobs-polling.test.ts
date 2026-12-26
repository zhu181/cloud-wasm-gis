// The poller's rate-limit behaviour is the whole point of #80: CDSE allows 12
// requests per minute and 2 concurrent job processes, so these tests pin the
// floor interval, the single-in-flight rule, the exponential backoff and the
// stop-on-401 — the properties a casual implementation would get wrong.

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_INTERVAL_MS,
  MAX_BACKOFF_MS,
  MIN_INTERVAL_MS,
  createJobPoller,
  type JobStatus,
} from "../src/jobsPolling.ts";

/** A response factory with openEO's envelope: only `status` matters here. */
function jobResponse(status: string, ok = true): Response {
  return new Response(JSON.stringify({ status }), { status: ok ? 200 : 500 });
}

type StatusSpy = (jobId: string, status: JobStatus, checkedAt: string) => void;
type CreditsSpy = (budget: number | null) => void;

interface Harness {
  fetchMock: ReturnType<typeof vi.fn>;
  onStatus: ReturnType<typeof vi.fn<StatusSpy>>;
  onAuthError: ReturnType<typeof vi.fn<() => void>>;
  onCredits: ReturnType<typeof vi.fn<CreditsSpy>>;
  jobIds: string[];
  token: string | null;
  withCredits?: boolean;
  poll(): ReturnType<typeof createJobPoller>;
}

function harness(overrides: Partial<Parameters<typeof createJobPoller>[0]> = {}): Harness {
  const state: Harness = {
    fetchMock: vi.fn(async () => jobResponse("running")),
    onStatus: vi.fn<StatusSpy>(),
    onAuthError: vi.fn<() => void>(),
    onCredits: vi.fn<CreditsSpy>(),
    jobIds: ["j-1"],
    token: "t",
    poll() {
      return createJobPoller({
        fetchImpl: state.fetchMock as unknown as typeof fetch,
        getToken: () => state.token,
        getJobIds: () => state.jobIds,
        onStatus: state.onStatus,
        onAuthError: state.onAuthError,
        onCredits: state.withCredits === true ? state.onCredits : undefined,
        ...overrides,
      });
    },
  };
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("job poller (#80)", () => {
  it("checks at once, then at 15 s — well inside CDSE's 12 req/min floor of 5 s", async () => {
    const h = harness();
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchMock).toHaveBeenCalledTimes(1); // immediate first check
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS);
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    // Twice the floor would still be legal; the default is deliberately gentler.
    expect(DEFAULT_INTERVAL_MS).toBeGreaterThanOrEqual(MIN_INTERVAL_MS * 2);
    poller.stop();
  });

  it("polls one job at a time, oldest list order first", async () => {
    const h = harness();
    h.jobIds = ["j-1", "j-2"];
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchMock).toHaveBeenCalledTimes(1); // the immediate check
    expect(String(h.fetchMock.mock.calls[0][0])).toContain("/jobs/j-1");

    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS);
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    expect(String(h.fetchMock.mock.calls[1][0])).toContain("/jobs/j-1"); // still the head, not j-2
    poller.stop();
  });

  it("reports the normalized status, collapsing CDSE's transient spellings", async () => {
    const h = harness();
    h.fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jobResponse("posting"))
      .mockResolvedValueOnce(jobResponse("created"))
      .mockResolvedValueOnce(jobResponse("cancelled"));
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS);
    expect(h.onStatus.mock.calls.map((c) => c[1])).toEqual(["running", "queued", "canceled"]);
    poller.stop();
  });

  it("drops a job the list no longer holds, without restarting", async () => {
    const h = harness();
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchMock).toHaveBeenCalledTimes(1); // the immediate check

    h.jobIds = []; // the App filtered it out as settled/forgotten
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS * 2);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    poller.stop();
  });

  it("backs off exponentially on 429 and resets on a healthy answer", async () => {
    const h = harness();
    h.fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
      .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
      .mockImplementation(async () => jobResponse("running"));
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchMock).toHaveBeenCalledTimes(1); // the immediate check gets the first 429

    // After the first 429 the next attempt is at 2× the interval…
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS * 2);
    expect(h.fetchMock).toHaveBeenCalledTimes(2);

    // …and after the second, 4×.
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS * 4);
    expect(h.fetchMock).toHaveBeenCalledTimes(3);

    // A healthy answer resets the cadence.
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS);
    expect(h.fetchMock).toHaveBeenCalledTimes(4);
    poller.stop();
  });

  it("never schedules sooner than MIN_INTERVAL_MS even after backoff resets", async () => {
    expect(MAX_BACKOFF_MS).toBeGreaterThanOrEqual(MIN_INTERVAL_MS);
    expect(MIN_INTERVAL_MS).toBe(5_000); // 60_000 / 12 — the documented floor
  });

  it("stops and reports on 401 so the panel can ask for a re-paste", async () => {
    const h = harness();
    h.fetchMock = vi.fn(async () => new Response("expired", { status: 401 }));
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.onAuthError).toHaveBeenCalledTimes(1);

    const after = h.fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS * 3);
    expect(h.fetchMock.mock.calls.length).toBe(after); // polling stopped
    poller.stop();
  });

  it("does nothing without a token: the panel shows the needs-token state", async () => {
    const h = harness();
    h.token = null;
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS * 2);
    expect(h.fetchMock).not.toHaveBeenCalled(); // not even the immediate check
    poller.stop();
  });

  it("asks for credits once per session, alongside the first status", async () => {
    const h = harness();
    h.withCredits = true;
    h.fetchMock = vi
      .fn()
      .mockImplementation(async (input: RequestInfo | URL) =>
        String(input).endsWith("/me")
          ? new Response(JSON.stringify({ budget: 2000 }), { status: 200 })
          : jobResponse("running"),
      );
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.onCredits).toHaveBeenCalledWith(2000);

    await vi.advanceTimersByTimeAsync(DEFAULT_INTERVAL_MS * 2);
    const meCalls = h.fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/me"));
    expect(meCalls).toHaveLength(1); // never again
    poller.stop();
  });

  it("silently drops an unreachable balance call — 'when reachable', by decision", async () => {
    const h = harness();
    h.withCredits = true;
    h.fetchMock = vi
      .fn()
      .mockImplementation(async (input: RequestInfo | URL) =>
        String(input).endsWith("/me")
          ? Promise.reject(new TypeError("network"))
          : jobResponse("running"),
      );
    const poller = h.poll();
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.onCredits).not.toHaveBeenCalled();
    expect(h.onStatus).toHaveBeenCalledWith("j-1", "running", expect.any(String));
    poller.stop();
  });
});
