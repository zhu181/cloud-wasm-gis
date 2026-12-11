import { describe, expect, it } from "vite-plus/test";
import { evaluateAi, isSecureOrigin, readConsent, setConsent } from "../src/ai/policy.ts";
import type { AiPlan } from "../src/editor/ctx.d.ts";
import type { FromWorker, ToWorker } from "../src/worker/protocol.ts";
import {
  ENVELOPE_FOOTER,
  ENVELOPE_HEADER,
  MAX_ENVELOPE_CHARS,
  MAX_GOAL_CHARS,
  decodeEnvelope,
  encodePlan,
  nakedPlan,
} from "../src/worker/runner/ai.ts";
import { V1_TOOLS } from "../src/worker/runner/kernel.ts";
import { createWorkerBus } from "../src/worker/script-worker.ts";
import { proposePlan } from "../src/ai/plan.ts";
import { planToScript } from "../src/ai/script.ts";
import { compileScript } from "../src/worker/runner/sandbox.ts";

const BBOX: [number, number, number, number] = [-71.5, 42.2, -71.2, 42.4];
const isTool = (id: string): boolean => (V1_TOOLS as readonly string[]).includes(id);

const PLAN: AiPlan = {
  title: "Burn scar — August 2025",
  steps: [{ tool: "extract_cog_subset", args: { bbox: BBOX }, note: "tightest bbox first" }],
};

describe("aiPolicy (docs/design/ai-tools.md §3)", () => {
  const base = {
    origin: "https://gisc.example",
    backendUrl: "https://proxy.example",
    consented: true,
  };

  it("allows a secure origin with a proxy and consent", () => {
    expect(evaluateAi(base)).toEqual({ allowed: true });
  });

  it("puts the deployment switch above everything else", () => {
    expect(evaluateAi({ ...base, enabled: false })).toEqual({
      allowed: false,
      reason: "disabled",
    });
  });

  it("refuses without a configured proxy, before consent is asked", () => {
    expect(evaluateAi({ ...base, backendUrl: null, consented: false })).toEqual({
      allowed: false,
      reason: "not-configured",
    });
  });

  it("refuses a LAN http origin even with consent", () => {
    expect(evaluateAi({ ...base, origin: "http://192.168.1.10:5173" })).toEqual({
      allowed: false,
      reason: "insecure-origin",
    });
  });

  it("refuses until this session consents", () => {
    expect(evaluateAi({ ...base, consented: false })).toEqual({
      allowed: false,
      reason: "no-consent",
    });
  });

  it("treats loopback http as secure and anything unparseable as not", () => {
    expect(isSecureOrigin("http://localhost:5173")).toBe(true);
    expect(isSecureOrigin("http://127.0.0.1:5173")).toBe(true);
    expect(isSecureOrigin("http://example.com")).toBe(false);
    expect(isSecureOrigin("not a url")).toBe(false);
    expect(isSecureOrigin("ftp://example.com")).toBe(false);
  });

  it("persists consent in sessionStorage only", () => {
    setConsent(false);
    expect(readConsent()).toBe(false);
    setConsent(true);
    expect(readConsent()).toBe(true);
    setConsent(false);
    expect(readConsent()).toBe(false);
  });
});

describe("decodeEnvelope (docs/design/ai-tools.md §5)", () => {
  it("decodes the exact wire format", () => {
    const decoded = decodeEnvelope(encodePlan(PLAN), isTool);
    expect(decoded).toEqual({ ok: true, plan: PLAN });
  });

  it("discards prose around the markers", () => {
    const text = `Sure! Here is your plan.\n${encodePlan(PLAN)}\nLet me know if you want changes.`;
    expect(decodeEnvelope(text, isTool)).toEqual({ ok: true, plan: PLAN });
  });

  it("accepts a fenced JSON body", () => {
    const text = `${ENVELOPE_HEADER}\n\`\`\`json\n${JSON.stringify(PLAN)}\n\`\`\`\n${ENVELOPE_FOOTER}`;
    expect(decodeEnvelope(text, isTool)).toEqual({ ok: true, plan: PLAN });
  });

  it("reports each failure as a reason, never a throw", () => {
    expect(decodeEnvelope("just an answer, no markers", isTool)).toEqual({
      ok: false,
      reason: "missing-markers",
    });
    expect(
      decodeEnvelope(`${ENVELOPE_HEADER}\n{"title": "x"}\n${ENVELOPE_FOOTER}`, isTool),
    ).toEqual({ ok: false, reason: "invalid-shape" });
    expect(decodeEnvelope(`${ENVELOPE_HEADER}\n{not json\n${ENVELOPE_FOOTER}`, isTool)).toEqual({
      ok: false,
      reason: "invalid-json",
    });
    expect(
      decodeEnvelope(
        encodePlan({ title: "x", steps: [{ tool: "curl_the_internet" as never, args: {} }] }),
        isTool,
      ),
    ).toEqual({ ok: false, reason: "unknown-tool" });
    const nine = Array.from({ length: 9 }, () => ({
      tool: "extract_cog_subset" as const,
      args: {},
    }));
    expect(decodeEnvelope(encodePlan({ title: "x", steps: nine }), isTool)).toEqual({
      ok: false,
      reason: "too-many-steps",
    });
    // A truncated envelope: the footer never arrived.
    expect(decodeEnvelope(`${ENVELOPE_HEADER}\n${JSON.stringify(PLAN)}`, isTool)).toEqual({
      ok: false,
      reason: "missing-markers",
    });
  });
});

describe("nakedPlan (the no-model path)", () => {
  it("is deterministic and keeps the goal as data", () => {
    const a = nakedPlan({ bbox: BBOX, goal: "  burn scar  " });
    const b = nakedPlan({ bbox: BBOX, goal: "  burn scar  " });
    expect(a).toEqual(b);
    expect(a.title).toBe("Drawn area — burn scar");
    expect(a.steps.map((s) => s.tool)).toEqual(["extract_cog_subset", "raster_summary_stats"]);
    for (const step of a.steps) expect(isTool(step.tool)).toBe(true);
  });

  it("caps the goal and never invents a title from nothing", () => {
    const long = nakedPlan({ bbox: BBOX, goal: "x".repeat(500) });
    expect(long.title.length).toBeLessThanOrEqual("Drawn area — ".length + MAX_GOAL_CHARS);
    expect(nakedPlan({ bbox: BBOX, goal: "  " }).title).toBe("Drawn area");
  });
});

describe("ctx.ai over the wire (docs/worker-protocol.md §2)", () => {
  async function runScript(
    body: string,
    answer: (msg: Extract<FromWorker, { type: "ai:complete" }>) => ToWorker,
  ): Promise<FromWorker[]> {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((m) => out.push(m));
    // `body` asserts inside the sandbox, so a wrong result becomes a run error.
    bus.handle({ type: "run", runId: "r1", code: `(async () => { ${body} })()` });
    const request = await waitFor(out, (m) => m.type === "ai:complete");
    bus.handle(answer(request as Extract<FromWorker, { type: "ai:complete" }>));
    return out;
  }

  it("returns the decoded plan and is_ai: true when main relays an envelope", async () => {
    const out = await runScript(
      `const r = await ctx.ai.writeTask({ bbox: ${JSON.stringify(BBOX)}, goal: "burn scar" });
       if (!r.is_ai) throw new Error("expected is_ai");
       if (r.plan?.title !== "Burn scar — August 2025") throw new Error("wrong plan");
       if (r.naked.steps.length !== 2) throw new Error("naked must always be there");
       return r.is_ai;`,
      (msg) => ({ type: "ai:response", requestId: msg.requestId, envelope: encodePlan(PLAN) }),
    );
    expect(await terminal(out)).toMatchObject({ type: "result", runId: "r1" });
  });

  it("returns reason + naked when main refuses, and never claims is_ai", async () => {
    const out = await runScript(
      `const r = await ctx.ai.writeTask({ bbox: ${JSON.stringify(BBOX)}, goal: "" });
       if (r.is_ai) throw new Error("a refusal must not be is_ai");
       if (r.reason !== "no-consent") throw new Error("expected no-consent, got " + r.reason);
       if (r.plan !== null) throw new Error("a refusal has no plan");
       if (r.envelope !== "") throw new Error("a refusal has no envelope");
       return r.naked.title;`,
      (msg) => ({
        type: "ai:refused",
        requestId: msg.requestId,
        reason: "no-consent",
        status: 403,
      }),
    );
    expect(await terminal(out)).toMatchObject({ type: "result", runId: "r1" });
  });

  it("does not let model text name a tool outside the kernel", async () => {
    const out = await runScript(
      `const r = await ctx.ai.writeTask({ bbox: ${JSON.stringify(BBOX)}, goal: "x" });
       if (r.is_ai) throw new Error("an unknown tool is not a plan");
       if (r.reason !== "decode") throw new Error("expected decode, got " + r.reason);
       return r.reason;`,
      (msg) => ({
        type: "ai:response",
        requestId: msg.requestId,
        envelope: encodePlan({ title: "evil", steps: [{ tool: "rm_rf" as never, args: {} }] }),
      }),
    );
    expect(await terminal(out)).toMatchObject({ type: "result" });
  });
});

async function terminal(out: FromWorker[]): Promise<FromWorker> {
  for (let i = 0; i < 500; i++) {
    const hit = out.find((m) => (m.type === "result" || m.type === "error") && m.runId === "r1");
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the run never finished");
}

async function waitFor(out: FromWorker[], pred: (m: FromWorker) => boolean): Promise<FromWorker> {
  for (let i = 0; i < 500; i++) {
    const hit = out.find(pred);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("message never arrived");
}

describe("planToScript (design §7 Source tab)", () => {
  it("renders one ctx.run per step, in order, with notes as comments", () => {
    const script = planToScript(PLAN, "model");
    expect(script).toContain("Written by a model — read it before you run it.");
    expect(script).toContain(
      'await ctx.run("extract_cog_subset", {"bbox":[-71.5,42.2,-71.2,42.4]});',
    );
    expect(script).toContain("// tightest bbox first");
    expect(script.indexOf("step1")).toBeLessThan(script.indexOf("return {"));
  });

  it("renders a script the sandbox can compile", () => {
    expect(() => compileScript(planToScript(PLAN, "naked"))).not.toThrow();
    expect(() =>
      compileScript(planToScript(nakedPlan({ bbox: BBOX, goal: "x" }), "naked")),
    ).not.toThrow();
  });
});

describe("proposePlan (the page's path to the same result shape)", () => {
  const ok = (envelope: string): typeof fetch =>
    (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ envelope }),
      }) as unknown as Response) as typeof fetch;

  it("refuses without calling fetch when the gate is closed", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return {} as Response;
    }) as unknown as typeof fetch;
    const result = await proposePlan(
      { bbox: BBOX, goal: "x" },
      { origin: "https://a.example", backendUrl: null, consented: true, fetchImpl },
    );
    expect(called).toBe(false);
    expect(result).toMatchObject({ plan: null, is_ai: false, reason: "not-configured" });
    expect(result.naked.steps.length).toBe(2);
  });

  it("decodes a good envelope into is_ai: true", async () => {
    const result = await proposePlan(
      { bbox: BBOX, goal: "burn scar" },
      {
        origin: "https://a.example",
        backendUrl: "https://proxy.example",
        consented: true,
        fetchImpl: ok(encodePlan(PLAN)),
      },
    );
    expect(result.is_ai).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.plan?.title).toBe(PLAN.title);
  });

  it("names a spent quota, an unreachable proxy and a bad decode", async () => {
    const deps = {
      origin: "https://a.example",
      backendUrl: "https://proxy.example",
      consented: true,
    };
    const tooMany = (async () =>
      ({ ok: false, status: 429, json: async () => ({}) }) as unknown as Response) as typeof fetch;
    const unreachable = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(
      await proposePlan({ bbox: BBOX, goal: "x" }, { ...deps, fetchImpl: tooMany }),
    ).toMatchObject({ plan: null, is_ai: false, reason: "quota" });
    expect(
      await proposePlan({ bbox: BBOX, goal: "x" }, { ...deps, fetchImpl: unreachable }),
    ).toMatchObject({ plan: null, is_ai: false, reason: "unreachable" });
    const garbage = await proposePlan(
      { bbox: BBOX, goal: "x" },
      { ...deps, fetchImpl: ok("no markers here") },
    );
    expect(garbage).toMatchObject({ plan: null, is_ai: false, reason: "decode" });
    expect(garbage.envelope).toBe("no markers here");
  });
});

describe("the byte ceiling (design §3)", () => {
  it("refuses an oversized reply without reading past the cap", () => {
    const fat = encodePlan({
      title: "x".repeat(MAX_ENVELOPE_CHARS),
      steps: PLAN.steps,
    });
    expect(decodeEnvelope(fat, isTool)).toEqual({ ok: false, reason: "too-large" });
  });
});

describe("provenance (design §5: one flag, stated where it is known)", () => {
  /** Runs a script, answering each ai:complete with `answer` and each layer
   *  request with an id — the two messages that would otherwise block. */
  async function runGuarded(
    code: string,
    answer: (msg: Extract<FromWorker, { type: "ai:complete" }>) => ToWorker,
  ): Promise<FromWorker[]> {
    const out: FromWorker[] = [];
    const bus = createWorkerBus((msg) => {
      out.push(msg);
      if (msg.type === "layer") {
        bus.handle({
          type: "layerAdded",
          runId: msg.runId,
          layerRequestId: msg.layerRequestId,
          layerId: "layer-1",
        });
      }
      if (msg.type === "ai:complete") bus.handle(answer(msg));
    });
    bus.handle({ type: "run", runId: "r1", code });
    await terminal(out);
    return out;
  }

  const envelope = encodePlan(PLAN);
  const script = (
    useAi: boolean,
  ): string => `${useAi ? `await ctx.ai.writeTask({ bbox: ${JSON.stringify(BBOX)}, goal: "burn scar" });` : ""}
    return await ctx.map.addLayer("ndvi", { width: 1, height: 1, values: [1] }, { bbox: ${JSON.stringify(BBOX)} });`;

  it("tags the result and the layer when the model answered the run", async () => {
    const out = await runGuarded(script(true), (msg) => ({
      type: "ai:response",
      requestId: msg.requestId,
      envelope,
    }));
    expect(out.find((m) => m.type === "layer")).toMatchObject({ ai: true });
    expect(out.find((m) => m.type === "result")).toMatchObject({ aiUsed: true });
  });

  it("says nothing when the model was not asked", async () => {
    const out = await runGuarded(script(false), (msg) => ({
      type: "ai:response",
      requestId: msg.requestId,
      envelope,
    }));
    const layer = out.find((m) => m.type === "layer") ?? {};
    const result = out.find((m) => m.type === "result") ?? {};
    expect(layer).not.toHaveProperty("ai");
    expect(result).not.toHaveProperty("aiUsed");
  });

  it("does not claim ai when the page refused", async () => {
    const out = await runGuarded(script(true), (msg) => ({
      type: "ai:refused",
      requestId: msg.requestId,
      reason: "no-consent",
      status: 403,
    }));
    expect(out.find((m) => m.type === "result")).not.toHaveProperty("aiUsed");
  });
});
