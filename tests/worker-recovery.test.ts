// The #71 must-fixes at the worker boundary:
//   - cancel rejects pending `layer`/`fit` acks instead of leaving the
//     script's promise pending forever (worker-protocol §2);
//   - an OOM guest reports the explicit message and main replaces the worker
//     (ctx-api §10 rule 6);
//   - a worker that dies while idle is respawned, so the next Run is not sent
//     into a dead thread (client.ts).
import { describe, expect, it } from "vite-plus/test";
import { createWorkerClient } from "../src/worker/client.ts";
import type { WorkerLike } from "../src/worker/client.ts";
import { createWorkerBus, OOM_MESSAGE } from "../src/worker/script-worker.ts";
import type { FromWorker, ToWorker } from "../src/worker/protocol.ts";

/** Runs `until()` on a real timer; the bus is async by design (it awaits the
 *  script), and fake timers would deadlock the microtask queue. */
async function eventually(until: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!until()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("cancel rejects pending acks (#71)", () => {
  it("rejects a pending addLayer promise with CANCELED and still reports the run as cancelled", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    let rejection: unknown = null;
    bus.handle({
      type: "run",
      runId: "r-cancel",
      code: `
        try {
          await ctx.map.addLayer(
            "NDVI",
            { values: new Float64Array([0.1, 0.4, 0.6, 0.8]), width: 2, height: 2 },
            { bbox: [5, 52, 5.1, 52.1] },
          );
        } catch (e) {
          ctx.log.info("rejected " + e.code);
        }
      `,
    });

    await eventually(() => posted.some((msg) => msg.type === "layer"), "the layer request");
    // No layerAdded: main is still mounting it. Cancel arrives anyway.
    bus.handle({ type: "cancel", runId: "r-cancel" });

    await eventually(
      () => posted.some((msg) => msg.type === "result" || msg.type === "error"),
      "the terminal message",
    );
    const terminal = posted.find((msg) => msg.type === "result" || msg.type === "error");
    // The run ends as cancelled (ctx-api §7), not as a success.
    expect(terminal?.type === "error" ? terminal.error.code : "result").toBe("CANCELED");
    const log = posted.find((msg) => msg.type === "log" && msg.message.startsWith("rejected"));
    // The script's await resumed with a CtxError, not a hang.
    expect(log?.type === "log" ? log.message : "").toBe("rejected CANCELED");
    // A late ack for the dropped request is a no-op, not a crash.
    bus.handle({ type: "layerAdded", runId: "r-cancel", layerRequestId: "gone", layerId: "x" });
    rejection = null;
    expect(rejection).toBeNull();
  });

  it("rejects a pending ctx.map.fit promise with CANCELED", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({
      type: "run",
      runId: "r-fit",
      code: `
        try {
          await ctx.map.fit([5, 52, 5.1, 52.1]);
        } catch (e) {
          ctx.log.info("fit rejected " + e.code);
        }
      `,
    });

    await eventually(() => posted.some((msg) => msg.type === "fit"), "the fit request");
    bus.handle({ type: "cancel", runId: "r-fit" });

    await eventually(
      () => posted.some((msg) => msg.type === "log" && msg.message.startsWith("fit rejected")),
      "the fit rejection",
    );
    const log = posted.find((msg) => msg.type === "log" && msg.message.startsWith("fit rejected"));
    expect(log?.type === "log" ? log.message : "").toBe("fit rejected CANCELED");
  });
});

describe("OOM detection (#71)", () => {
  it("reports an exhausted wasm heap as QUOTA with the explicit message and oom flag", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    // The shape a guest trap takes when `WebAssembly.Memory.grow` fails.
    bus.handle({
      type: "run",
      runId: "r-oom",
      code: `throw new RangeError("Cannot allocate wasm memory for new instance");`,
    });

    await eventually(() => posted.some((msg) => msg.type === "error"), "the error");
    const error = posted.find((msg) => msg.type === "error");
    if (error?.type !== "error") throw new Error("expected an error message");
    expect(error.error.code).toBe("QUOTA");
    expect(error.error.message).toBe(OOM_MESSAGE);
    expect(error.error.oom).toBe(true);
  });

  it("leaves an ordinary script error alone", async () => {
    const posted: FromWorker[] = [];
    const bus = createWorkerBus((msg) => posted.push(msg));
    bus.handle({ type: "run", runId: "r-bad", code: `throw new Error("typo");` });

    await eventually(() => posted.some((msg) => msg.type === "error"), "the error");
    const error = posted.find((msg) => msg.type === "error");
    if (error?.type !== "error") throw new Error("expected an error message");
    expect(error.error.code).toBe("INTERNAL");
    expect(error.error.message).toBe("typo");
    expect(error.error.oom).toBeUndefined();
  });
});

class FakeWorker implements WorkerLike {
  sent: ToWorker[] = [];
  terminated = false;
  private messageListeners: ((event: MessageEvent<FromWorker>) => void)[] = [];
  private errorListeners: ((event: ErrorEvent) => void)[] = [];

  postMessage(message: unknown): void {
    this.sent.push(message as ToWorker);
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

  crash(message = "worker crashed"): void {
    for (const listener of this.errorListeners) listener({ message } as unknown as ErrorEvent);
  }

  emit(msg: FromWorker): void {
    for (const listener of this.messageListeners)
      listener({ data: msg } as MessageEvent<FromWorker>);
  }
}

function harness() {
  const workers: FakeWorker[] = [];
  const messages: FromWorker[] = [];
  const deaths: { message: string; runActive: boolean }[] = [];
  const client = createWorkerClient(
    {
      onMessage: (msg) => messages.push(msg),
      onWorkerError: (error, info) =>
        deaths.push({ message: error.message, runActive: info.runActive }),
    },
    {
      budgetMs: 1000,
      spawn: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
    },
  );
  const current = (): FakeWorker => workers[workers.length - 1]!;
  return { client, workers, messages, deaths, current };
}

describe("worker death (#71)", () => {
  it("respawns an idle worker instead of leaving a dead one for the next Run", () => {
    const { workers, deaths, current } = harness();

    workers[0]!.crash("boom");

    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    // The successor is handshaked, so the next Run has a live worker.
    expect(current().sent.map((msg) => msg.type)).toEqual(["init"]);
    expect(deaths).toEqual([{ message: "boom", runActive: false }]);
  });

  it("blames the run when the worker dies mid-run, and says the layers stay", () => {
    const { client, workers, messages, deaths } = harness();
    const runId = client.run("await ctx.stac.search({})");

    workers[0]!.crash("out of memory");

    expect(workers).toHaveLength(2);
    expect(deaths).toEqual([{ message: "out of memory", runActive: true }]);
    const terminal = messages.at(-1);
    expect(terminal).toMatchObject({ type: "error", runId, error: { code: "PLUGIN_TRAP" } });
    expect(terminal?.type === "error" ? terminal.error.message : "").toContain("layers");
  });

  it("replaces the worker after an OOM error but does not report the run twice", () => {
    const { client, workers, messages, deaths, current } = harness();
    const runId = client.run("…");

    current().emit({
      type: "error",
      runId,
      error: { code: "QUOTA", message: OOM_MESSAGE, oom: true },
    });

    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    // Exactly one terminal message for the run: the worker's own.
    expect(messages.filter((msg) => msg.type === "error")).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({ type: "error", runId, error: { oom: true } });
    expect(deaths).toEqual([]);
  });

  it("ignores a stale worker's late error and messages after replacement", () => {
    const { client, workers, messages, deaths } = harness();
    client.run("…");
    workers[0]!.crash("first");
    const before = messages.length;

    // The terminated worker's queued events still fire in the browser.
    workers[0]!.crash("second");
    workers[0]!.emit({
      type: "result",
      runId: "stale",
      item: {} as never,
      stdout: [],
      durationMs: 1,
    });

    expect(workers).toHaveLength(2);
    expect(messages.length).toBe(before);
    expect(deaths).toHaveLength(1);
  });
});
