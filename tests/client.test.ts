// Worker death and the plugin watchdog (docs/worker-protocol.md §2).
//
// `_start` is one synchronous call inside the worker, so nothing the worker
// can do will interrupt a hung plugin. Everything that makes a hung plugin
// survivable therefore lives in client.ts and is tested here with a fake
// worker: arm on `pluginStarted`, kill on budget or cancel, respawn, re-send
// the handshake, and synthesise *one* terminal message for the dead run.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createWorkerClient, PLUGIN_BUDGET_MS } from "../src/worker/client.ts";
import type { WorkerLike } from "../src/worker/client.ts";
import type { FromWorker, ToWorker } from "../src/worker/protocol.ts";

class FakeWorker implements WorkerLike {
  sent: { msg: ToWorker; transfer?: Transferable[] }[] = [];
  terminated = false;
  private messageListeners: ((event: MessageEvent<FromWorker>) => void)[] = [];
  private errorListeners: ((event: ErrorEvent) => void)[] = [];

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.sent.push({ msg: message as ToWorker, transfer });
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    if (type === "message") {
      this.messageListeners.push(listener as (event: MessageEvent<FromWorker>) => void);
    } else if (type === "error") {
      this.errorListeners.push(listener as (event: ErrorEvent) => void);
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  /** The worker posting to main. */
  emit(msg: FromWorker): void {
    for (const listener of this.messageListeners)
      listener({ data: msg } as MessageEvent<FromWorker>);
  }
}

function harness(budgetMs = 1000) {
  const workers: FakeWorker[] = [];
  const messages: FromWorker[] = [];
  const client = createWorkerClient(
    { onMessage: (msg) => messages.push(msg) },
    {
      budgetMs,
      spawn: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
    },
  );
  const current = (): FakeWorker => workers[workers.length - 1]!;
  return { client, workers, messages, current };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("handshake", () => {
  it("sends init as soon as the worker exists", () => {
    const { current } = harness();
    expect(current().sent[0]).toEqual({
      msg: { type: "init", accessToken: null, backendUrl: null },
      transfer: undefined,
    });
  });

  it("uploads a plugin with its buffer in the transfer list, and keeps a copy", () => {
    const { client, current } = harness();
    const wasm = new ArrayBuffer(8);

    client.addPlugin("p.wasm", wasm);

    const upload = current().sent.find((sent) => sent.msg.type === "plugin");
    expect(upload?.transfer).toEqual([upload?.msg.type === "plugin" ? upload.msg.wasm : null]);
    expect(upload?.msg).toMatchObject({ type: "plugin", name: "p.wasm" });
  });
});

describe("plugin watchdog", () => {
  it("kills and replaces the worker when a plugin exceeds its budget", () => {
    vi.useFakeTimers();
    const { client, workers, messages, current } = harness(1000);
    const runId = client.run("await ctx.plugin.run('p', { tool: 't' })");

    current().emit({ type: "pluginStarted", runId, tool: "t" });
    vi.advanceTimersByTime(999);
    expect(current().terminated).toBe(false);

    vi.advanceTimersByTime(1);
    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    expect(messages.at(-1)).toMatchObject({
      type: "error",
      runId,
      error: { code: "PLUGIN_TRAP", message: expect.stringContaining("budget") },
    });
  });

  it("does not arm the watchdog for an ordinary script run", () => {
    vi.useFakeTimers();
    const { client, workers } = harness(PLUGIN_BUDGET_MS);
    client.run("ctx.log.info('hi')");

    vi.advanceTimersByTime(PLUGIN_BUDGET_MS);

    expect(workers).toHaveLength(1);
    expect(workers[0]!.terminated).toBe(false);
  });

  it("disarms on the terminal message, so a slow-but-finished run is not killed", () => {
    vi.useFakeTimers();
    const { client, workers, current } = harness(1000);
    const runId = client.run("…");
    current().emit({ type: "pluginStarted", runId, tool: "t" });
    current().emit({ type: "result", runId, item: {} as never, stdout: [], durationMs: 5 });

    vi.advanceTimersByTime(5000);

    expect(workers).toHaveLength(1);
  });

  it("re-sends init and every uploaded plugin to the replacement worker", () => {
    vi.useFakeTimers();
    const { client, current } = harness(1000);
    client.addPlugin("a.wasm", new ArrayBuffer(4));
    const runId = client.run("…");
    current().emit({ type: "pluginStarted", runId, tool: "t" });

    vi.advanceTimersByTime(1000);

    const fresh = current();
    expect(fresh.sent.map((sent) => sent.msg.type)).toEqual(["plugin", "init"]);
  });

  it("replays the backend URL to the replacement worker", () => {
    vi.useFakeTimers();
    const { client, current } = harness(1000);
    client.init({ accessToken: "tok", backendUrl: "https://api.example.dev" });
    const runId = client.run("…");
    current().emit({ type: "pluginStarted", runId, tool: "t" });

    vi.advanceTimersByTime(1000);

    expect(current().sent.at(-1)?.msg).toEqual({
      type: "init",
      accessToken: "tok",
      backendUrl: "https://api.example.dev",
    });
  });
});

describe("cancel", () => {
  it("escalates to terminate + CANCELED while a plugin is running", () => {
    const { client, workers, messages, current } = harness();
    const runId = client.run("…");
    current().emit({ type: "pluginStarted", runId, tool: "t" });

    client.cancel(runId);

    expect(workers[0]!.terminated).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: "error", runId, error: { code: "CANCELED" } });
  });

  it("stays cooperative before pluginStarted", () => {
    const { client, workers, current } = harness();
    const runId = client.run("…");

    client.cancel(runId);

    expect(workers[0]!.terminated).toBe(false);
    expect(current().sent.at(-1)).toEqual({ msg: { type: "cancel", runId }, transfer: undefined });
  });
});
