// `ctx.ai` (docs/ctx-api.md §5b; design: docs/design/ai-tools.md).
//
// Two halves, deliberately separated:
//   • nakedPlan is deterministic and model-free. It is what the API promises
//     when no model answers, and it is what the E2E test exercises.
//   • decodeEnvelope is total: model text in, a plan or a reason out, never a
//     throw. Unknown tool ids fail the decode instead of reaching the kernel.

import type { AiApi, AiPlan, AiPlanStep, AiResult, V1ToolId } from "../../editor/ctx.d.ts";
import type { BBox, FromWorker, RunId } from "../protocol.ts";
import { CtxError } from "./errors.ts";

export const ENVELOPE_HEADER = "BEGIN_GIS_PLAN_V1";
export const ENVELOPE_FOOTER = "END_GIS_PLAN_V1";

/** A plan never has more steps than this (design §8). */
export const MAX_STEPS = 8;
/** The goal is user input and travels as data; 200 characters is the cap. */
export const MAX_GOAL_CHARS = 200;

export type DecodeFailure =
  | "missing-markers"
  | "invalid-json"
  | "invalid-shape"
  | "unknown-tool"
  | "too-many-steps";

export type Decoded = { ok: true; plan: AiPlan } | { ok: false; reason: DecodeFailure };

/** One model answer as main relays it back; a refusal has no envelope at all. */
export type AiAnswer = { envelope: string } | { reason: string; status: number };

export interface AiHooks {
  runId: RunId;
  post: (msg: FromWorker) => void;
  isCancelled: () => boolean;
  /** Aborted when the run is cancelled, so a pending request settles. */
  signal: AbortSignal;
  registerAiWaiter: (requestId: string, resolve: (answer: AiAnswer) => void) => void;
  /** The kernel allowlist, as ids (kernel.ts `V1_TOOLS`). */
  toolIds: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Strips one surrounding markdown fence, tolerating a language tag: models
 *  wrap JSON in ```json even when told not to. */
function unfence(body: string): string {
  const fence = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/;
  const match = fence.exec(body);
  return match ? match[1]!.trim() : body;
}

/** Locates the marked region. Prose before/after the markers is discarded,
 *  because a chatty preamble is a formatting habit, not a decode failure. */
function extractBody(text: string): string | null {
  const start = text.indexOf(ENVELOPE_HEADER);
  if (start < 0) return null;
  const from = start + ENVELOPE_HEADER.length;
  const end = text.indexOf(ENVELOPE_FOOTER, from);
  if (end < 0) return null;
  return text.slice(from, end).trim();
}

function asPlan(value: unknown, isToolId: (id: string) => boolean): Decoded {
  if (!isRecord(value)) return { ok: false, reason: "invalid-shape" };
  const title = value.title;
  const steps = value.steps;
  if (typeof title !== "string" || title.trim() === "") {
    return { ok: false, reason: "invalid-shape" };
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, reason: "invalid-shape" };
  }
  if (steps.length > MAX_STEPS) return { ok: false, reason: "too-many-steps" };
  const out: AiPlanStep[] = [];
  for (const step of steps) {
    if (!isRecord(step)) return { ok: false, reason: "invalid-shape" };
    if (typeof step.tool !== "string") return { ok: false, reason: "invalid-shape" };
    if (!isToolId(step.tool)) return { ok: false, reason: "unknown-tool" };
    const args = step.args === undefined ? {} : step.args;
    if (!isRecord(args)) return { ok: false, reason: "invalid-shape" };
    if (step.note !== undefined && typeof step.note !== "string") {
      return { ok: false, reason: "invalid-shape" };
    }
    out.push({
      tool: step.tool as V1ToolId,
      args,
      ...(typeof step.note === "string" ? { note: step.note } : {}),
    });
  }
  return { ok: true, plan: { title: title.trim(), steps: out } };
}

/**
 * Total decode: every model failure mode becomes a reason. `isToolId` is the
 * kernel allowlist; an envelope that names anything else is not a plan.
 */
export function decodeEnvelope(text: string, isToolId: (id: string) => boolean): Decoded {
  const body = extractBody(text);
  if (body === null) return { ok: false, reason: "missing-markers" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfence(body));
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  return asPlan(parsed, isToolId);
}

/** Round-trips a plan through the wire format (tests, and the Copy button). */
export function encodePlan(plan: AiPlan): string {
  return `${ENVELOPE_HEADER}\n${JSON.stringify(plan)}\n${ENVELOPE_FOOTER}`;
}

/**
 * The plan this app builds with no model at all: same shape, same step order,
 * args the kernel would default. Deterministic by construction — no clock, no
 * network, no model — so `same input → same plan` is testable and true.
 */
export function nakedPlan(input: { bbox: BBox; goal: string }): AiPlan {
  const goal = input.goal.trim().slice(0, MAX_GOAL_CHARS);
  return {
    title: goal === "" ? "Drawn area" : `Drawn area — ${goal}`,
    steps: [
      {
        tool: "extract_cog_subset",
        args: { bbox: input.bbox },
        note: "the bbox as drawn; no model was asked",
      },
      { tool: "raster_summary_stats", args: {}, note: "check what the subset actually holds" },
    ],
  };
}

const CANCELED = "the run was cancelled";

export function createAiApi(hooks: AiHooks): AiApi {
  const known = new Set(hooks.toolIds);
  const isToolId = (id: string): boolean => known.has(id);
  let counter = 0;

  return {
    async writeTask(input) {
      const naked = nakedPlan(input);
      if (hooks.isCancelled()) throw new CtxError(CANCELED, { code: "CANCELED" });

      const requestId = `ai-${hooks.runId}-${++counter}`;
      const goal = input.goal.slice(0, MAX_GOAL_CHARS);
      const answer = await new Promise<AiAnswer | "aborted">((resolve) => {
        hooks.registerAiWaiter(requestId, resolve);
        hooks.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
        hooks.post({
          type: "ai:complete",
          runId: hooks.runId,
          requestId,
          tool: "writeTask",
          input: { bbox: input.bbox, goal },
        });
      });

      if (answer === "aborted") throw new CtxError(CANCELED, { code: "CANCELED" });
      if ("reason" in answer) {
        const result: AiResult = {
          plan: null,
          envelope: "",
          is_ai: false,
          naked,
          reason: answer.reason,
        };
        return result;
      }
      const decoded = decodeEnvelope(answer.envelope, isToolId);
      const result: AiResult = decoded.ok
        ? { plan: decoded.plan, envelope: answer.envelope, is_ai: true, naked }
        : { plan: null, envelope: answer.envelope, is_ai: false, naked, reason: "decode" };
      return result;
    },
  };
}
