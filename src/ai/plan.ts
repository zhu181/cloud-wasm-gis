// The page-side half of `ctx.ai`: propose a plan from the Explorer, through the
// same gate and the same decoder the worker uses (design §3–§5).
//
// Same shape as a script's `AiResult`, so the two callers can share one UI.

import type { AiResult } from "../editor/ctx.d.ts";
import type { BBox } from "../worker/protocol.ts";
import { isV1Tool } from "../worker/runner/tools.ts";
import { MAX_GOAL_CHARS, decodeEnvelope, nakedPlan } from "./envelope.ts";
import { evaluateAi, type AiReason } from "./policy.ts";

export interface ProposeDeps {
  origin: string;
  backendUrl: string | null;
  consented: boolean;
  enabled?: boolean;
  fetchImpl?: typeof fetch;
}

export type ProposeReason = AiReason | "quota" | "upstream" | "unreachable" | "decode";

/** Never throws: every failure is a `reason` plus the naked plan. */
export async function proposePlan(
  input: { bbox: BBox; goal: string },
  deps: ProposeDeps,
): Promise<AiResult> {
  const naked = nakedPlan(input);
  const policy = evaluateAi({
    origin: deps.origin,
    backendUrl: deps.backendUrl,
    consented: deps.consented,
    ...(deps.enabled !== undefined ? { enabled: deps.enabled } : {}),
  });
  if (!policy.allowed) {
    return { plan: null, envelope: "", is_ai: false, naked, reason: policy.reason };
  }

  const doFetch = deps.fetchImpl ?? fetch;
  const goal = input.goal.slice(0, MAX_GOAL_CHARS);
  let envelope: string;
  try {
    const res = await doFetch(`${deps.backendUrl ?? ""}/api/ai/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "writeTask", input: { bbox: input.bbox, goal } }),
    });
    if (!res.ok) {
      return {
        plan: null,
        envelope: "",
        is_ai: false,
        naked,
        reason: res.status === 429 ? "quota" : "upstream",
      };
    }
    const body = (await res.json()) as { envelope?: unknown };
    if (typeof body.envelope !== "string") {
      return { plan: null, envelope: "", is_ai: false, naked, reason: "upstream" };
    }
    envelope = body.envelope;
  } catch {
    return { plan: null, envelope: "", is_ai: false, naked, reason: "unreachable" };
  }

  const decoded = decodeEnvelope(envelope, isV1Tool);
  if (!decoded.ok) {
    return { plan: null, envelope, is_ai: false, naked, reason: "decode" };
  }
  return { plan: decoded.plan, envelope, is_ai: true, naked };
}

/** One sentence per reason, for the Propose tab (design §7). */
export const REASON_TEXT: Record<ProposeReason, string> = {
  disabled: "This deployment has AI switched off. The plan below is built locally.",
  "not-configured":
    "No backend proxy is configured, so there is nowhere to send a request. The plan below is built locally.",
  "insecure-origin":
    "A model call needs a secure page (https or localhost). The plan below is built locally.",
  "no-consent": "AI is off for this session. Allow it to send this bbox and goal to the proxy.",
  quota: "The proxy's quota is spent right now. The plan below is built locally.",
  upstream: "The proxy could not produce a plan. The plan below is built locally.",
  unreachable: "The proxy did not answer. The plan below is built locally.",
  decode:
    "The model answered in a form this app cannot read. Its text is below — read it before trusting a step.",
};
