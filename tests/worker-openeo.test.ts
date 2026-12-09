// Token plumbing: the pasted openEO token reaches `ctx.openeo` in the worker
// and is used as a bearer header, and it never comes back out (worker-protocol
// §2 `init` / `openEOConnect`; docs/ctx-api.md §6).

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createWorkerBus } from "../src/worker/script-worker.ts";
import type { FromWorker } from "../src/worker/protocol.ts";
import { OPENEO_AUTH_PREFIX } from "../src/worker/runner/openeo.ts";

const liveToken = (): string => {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    "sig",
  ].join(".");
};

const waitForResult = async (out: FromWorker[]): Promise<FromWorker> => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const terminal = out.find((msg) => msg.type === "result" || msg.type === "error");
    if (terminal !== undefined) return terminal;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("no terminal message");
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("worker token plumbing", () => {
  it("uses the init token for ctx.openeo and never hands it to the script", async () => {
    const token = liveToken();
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        seen.push(new Headers(init.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ user_id: "u-1" }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const out: FromWorker[] = [];
    const bus = createWorkerBus((msg) => out.push(msg));
    bus.handle({ type: "init", accessToken: token, backendUrl: null });
    // The script's only view of the connection is user + backend — no token field.
    bus.handle({
      type: "run",
      runId: "r-token",
      code: `return { connected: await ctx.openeo.connect(), hasToken: "token" in ctx.openeo };`,
    });

    const terminal = await waitForResult(out);
    expect(terminal.type).toBe("result");
    if (terminal.type !== "result") return;
    const serialized = JSON.stringify(terminal);
    expect(serialized).not.toContain(token);
    expect(seen).toEqual([`Bearer ${OPENEO_AUTH_PREFIX}${token}`]);
  });

  it("replaces the session token on openEOConnect", async () => {
    const first = liveToken();
    const second = liveToken();
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        seen.push(new Headers(init.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ user_id: "u-2" }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const out: FromWorker[] = [];
    const bus = createWorkerBus((msg) => out.push(msg));
    bus.handle({ type: "init", accessToken: first, backendUrl: null });
    bus.handle({ type: "openEOConnect", runId: "r-refresh", token: second });
    bus.handle({ type: "run", runId: "r-2", code: `await ctx.openeo.connect();` });

    expect((await waitForResult(out)).type).toBe("result");
    expect(seen).toEqual([`Bearer ${OPENEO_AUTH_PREFIX}${second}`]);
  });

  it("refuses a run before any token, with OPONEO_AUTH", async () => {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((msg) => out.push(msg));
    bus.handle({ type: "init", accessToken: null, backendUrl: null });
    bus.handle({ type: "run", runId: "r-none", code: `await ctx.openeo.connect();` });
    const terminal = await waitForResult(out);
    expect(terminal).toMatchObject({ type: "error", error: { code: "OPONEO_AUTH" } });
  });
});
