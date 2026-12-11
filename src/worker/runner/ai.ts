// `ctx.ai` (docs/ctx-api.md §5b; design: docs/design/ai-tools.md).
//
// Two halves, deliberately separated:
//   • nakedPlan is deterministic and model-free. It is what the API promises
//     when no model answers, and it is what the E2E test exercises.
//   • decodeEnvelope is total: model text in, a plan or a reason out, never a
//     throw. Unknown tool ids fail the decode instead of reaching the kernel.

import type { AiApi, AiResult } from "../../editor/ctx.d.ts";
import type { FromWorker, RunId } from "../protocol.ts";
import { MAX_GOAL_CHARS, decodeEnvelope, nakedPlan } from "../../ai/envelope.ts";

// The pure half lives in src/ai/envelope.ts (shared with the page); re-exported
// here so the worker-side import surface stays one module.
export {
  ENVELOPE_FOOTER,
  ENVELOPE_HEADER,
  MAX_ENVELOPE_CHARS,
  MAX_GOAL_CHARS,
  MAX_STEPS,
  decodeEnvelope,
  encodePlan,
  nakedPlan,
} from "../../ai/envelope.ts";
export type { DecodeFailure, Decoded } from "../../ai/envelope.ts";
import { CtxError } from "./errors.ts";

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
