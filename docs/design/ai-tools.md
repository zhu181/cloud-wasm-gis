# AI Tools — `ctx.ai`, the envelope, and the hidden-fallback contract

| Item | Value |
| --- | --- |
| Document status | Design final (ready to enter implementation) |
| Positioning | One model-backed tool behind a consent gate, with a deterministic fallback that never claims to be it |
| Depends on | `docs/ctx-api.md` §5b (the API), `docs/worker-protocol.md` §2 (the messages), `docs/thin-backend.md` (the proxy) |
| Generated | 2026-12-11 |

---

## 1. What ships

A script can ask a model to write a **plan** for a GIS task, and gets back three things, always:

```js
const r = await ctx.ai.writeTask({ bbox, goal: "burn scar last August" });
r.plan;      // { title, steps: [...] }  — what the model proposed, or null
r.envelope;  // the exact text the model returned, fence and all
r.is_ai;     // true when a model produced the plan, false when the fallback did
r.naked;     // the deterministic plan the app can produce with no model at all
```

The rule that shapes everything else: **`is_ai` is data, not decoration.** A run that fell back to `naked` must be
distinguishable from one that did not, in the script's own variables, in the layer's provenance, and in the UI. A
fallback that looks like a model is a lie the user pays for.

Not in scope: chat, prompt history, embeddings, a model SDK on the page, an `ctx.ai` member other than `writeTask`.

## 2. The API surface (`ctx.ai`)

```ts
interface AiPlanStep {
  tool: V1ToolId;              // a kernel tool id, not a URL
  args: Record<string, unknown>;
  note?: string;               // one line of why, shown in the Diff tab
}

interface AiPlan {
  title: string;               // "Burn scar — Sentinel-2 August 2025"
  steps: AiPlanStep[];         // 1..8, in execution order
}

interface AiResult {
  plan: AiPlan | null;         // null when the envelope could not be decoded
  envelope: string;            // the model's text, verbatim: never re-serialised
  is_ai: boolean;
  naked: AiPlan;               // deterministic; always present
  reason?: string;             // why there is no plan (gate, decode, quota)
}

interface AiApi {
  writeTask(input: { bbox: BBox; goal: string }): Promise<AiResult>;
}
```

`envelope` is returned verbatim because the Diff tab's job is to show what the model said, not what we wish it had
said. A re-serialised `JSON.stringify(plan)` hides exactly the malformed output a reader needs to see.

## 3. The consent gate

The gate is **main-side**, not worker-side, because every fact it needs lives there: the origin, the discovered
backend, and the session's consent. The worker only asks — the verdict arrives as the answer (`ai:refused`), so
there is no `init` flag to keep in sync with main's memory.

`src/ai/policy.ts` — pure, unit-tested:

```ts
export interface AiPolicyInput {
  origin: string;          // self.location.origin
  backendUrl: string | null; // from backend-config.json (ADR-0011)
  consented: boolean;      // sessionStorage flag, set by the UI slice
  enabled: boolean;        // deployment kill switch, default true
}

export type AiPolicy = { allowed: true } | { allowed: false; reason: AiReason };

export type AiReason = "not-configured" | "insecure-origin" | "no-consent" | "disabled";
```

Order matters and the order is the spec: `disabled` (a deployment said no) before `not-configured` (there is no
proxy) before `insecure-origin` (a LAN IP is not a secure context) before `no-consent` (this session has not said
yes). Each maps to one sentence in the rail, and none of them is an error the script has to catch — a blocked
gate returns `is_ai: false` with `reason`, and `naked` is still the plan.

**No key, no request.** The model key lives only in the proxy's environment (the proxy's own environment, never the bundle); the page never
sees it, never stores it, and `backend-config.json` never carries it. If the key is absent, `POST /api/ai/complete`
answers `503` and the gate reports `not-configured` on the next call.

## 4. The wire

Two messages, correlated by `requestId` (not `runId`: one run may ask twice, and a cancelled run's late answer must
not be delivered into the next one).

```ts
// worker → main
{ type: "ai:complete"; requestId: string; runId: RunId; tool: "writeTask"; input: { bbox: BBox; goal: string } }

// main → worker, exactly one of
{ type: "ai:response"; requestId: string; envelope: string }        // the model's text, verbatim
{ type: "ai:refused"; requestId: string; reason: string; status: number }  // no envelope at all
```

Main relays the envelope and does not decode it: the tool allowlist is the worker's (`V1_TOOLS`), so the same
validation that guards `ctx.run` guards a plan. The worker resolves the pending `ctx.ai.writeTask` promise with
`{ envelope }` or `{ reason, status }`; a second answer for the same `requestId` is ignored.

`ctx.ai.writeTask` awaits the response with the run's cancellation signal: a cancel rejects with `CANCELED` and
never leaves a pending promise behind (the same contract as `ctx.map.addLayer`). Main drops any response whose
`requestId` no longer has a waiter — that is how a cancelled run's answer is disposed of.

The proxy contract (`docs/thin-backend.md`):

```
POST /api/ai/complete  { tool, input }  →  200 { envelope, model, elapsedMs }
                                       →  429 | 503 { error }
```

## 5. The envelope

```
BEGIN_GIS_PLAN_V1
{"title":"Burn scar — August 2025","steps":[{"tool":"ndvi","args":{"input":"sentinel-2-l2a"},"note":"tightest NDVI window first"}]}
END_GIS_PLAN_V1
```

Plain JSON between two marker lines — not base64. Base64 is smaller in tokens and survives chat reformatting
better, but it makes the Diff tab unreadable and the failure mode invisible: a truncated body fails to decode
either way, and a *readable* one tells the user the model answered in German instead of JSON. Readability wins;
the markers are what make machine extraction possible despite fences, prose, or a trailing "let me know if…".

`decodeEnvelope(text)` is total: it returns `{ ok: true, plan }` or `{ ok: false, reason }`, never throws, and
rejects a plan whose `steps[].tool` is not a known kernel id — an envelope is model output, so it is validated like
any other untrusted input (§8).

## 6. Provenance

A plan's effect on a layer is one property, `is_ai`, written by `ctx.map.addLayer` when the run's script passed an
`AiResult` through it… which it does not, and should not. Instead:

- the **run** carries `ai_used: boolean` in its result item's `properties` (set at run end when any `ctx.ai` call
  returned `is_ai: true`);
- layers inherit `runId` already (ADR-0005), so the Layer panel can mark them from the run's record;
- the **Run rail** shows `ai` on the run's status line, next to the duration, and nothing else does.

That is deliberately weaker than per-step provenance: a step-accurate tag would live on the plan, not the layer, and
inventing it now would claim an accuracy the system does not have.

## 7. The tab (`Propose | Diff | Source | Run`)

The Explorer row gains one tab strip. It is the only new surface, and each tab answers one question:

| Tab | Shows | Built from |
|---|---|---|
| Propose | a goal input, the bbox in words, and the gate's verdict when it is closed | `AiPolicy` |
| Diff | the plan's steps, one row each: tool, args, note | `decodeEnvelope(...).plan` |
| Source | the generated script, editable, with a Copy button | the plan → script renderer |
| Run | the script's execution, i.e. the same Run path as the button | `onRun` |

`is_ai` appears in exactly one place in the UI — the Run tab's header line, `written by a model` or `written
locally` — because that is the moment a reader is deciding whether to trust the numbers. Marking it on the Diff tab
too would be honest but redundant, and redundant honesty reads as decoration.

## 8. Trust boundaries

The envelope is untrusted model output, and so is `ctx.ai`'s own return value. Concretely:

- **Validated, not trusted.** `decodeEnvelope` checks shape, step count (≤ 8), and that every `tool` is in
  `listTools()`. Unknown ids make the envelope undecodable, not executable.
- **Never executed as written.** The Diff tab is read-only; the Source tab holds a script the *user* inserts, and
  the Run tab runs only that. There is no path from model text to the evaluator without a human clicking Insert.
- **The goal string is user input, and it is small.** Capped at 200 characters, sent as data, never interpolated
  into the system instruction.
- **The proxy is the only network hop,** and it holds the key. The page's `fetch` to `/api/ai/complete` carries a
  goal string and a bbox; nothing else leaves the tab.

## 9. Testing

| Level | Test |
|---|---|
| Unit | `aiPolicy` — the four reasons, in order, and `disabled` beating everything |
| Unit | `decodeEnvelope` — clean, fenced, prose-wrapped, truncated, wrong tool id, 9 steps, non-JSON |
| Unit | `ctx.ai.writeTask` against a stub bus: envelope → `is_ai: true`; `reason` → `is_ai: false` + `naked`; cancel mid-flight rejects `CANCELED` |
| Unit | `naked.writeTask` is deterministic: same input, same plan, no network |
| E2E (Playwright, no model) | With AI unavailable, the Propose tab says why, Diff shows the naked plan, Run executes it, and the Run tab says "written locally" |

The E2E row is the one that matters: the feature must be fully usable with the model switched off, because that is
how it ships until a key exists.

## 10. Open (deliberately deferred)

- **A second tool** (`describeRaster`?) — no, until a real script asks for one. `writeTask` is the only member
  because it is the only one with a fallback.
- **Streaming** — a plan is ≤ 8 steps; a spinner that resolves in 2 s beats a stream that needs a reducer.
- **Client-side model** (WebGPU, Chrome's Prompt API) — revisit when a plan-sized prompt fits a local model without
  a 2 GB download; the gate and the envelope would not change.
- **`is_ai` on the Diff tab** — revisit if field feedback says the Run tab is read too late.

## 11. Milestones

| # | Slice | Done when |
|---|---|---|
| 1 | `ctx-api.md` §5b, `ctx.d.ts`, `aiPolicy`, `decodeEnvelope` + `naked` | The four pure units above pass; no network in any test |
| 2 | Protocol messages, `client.ts` handler, `POST /api/ai/complete` in the proxy docs | A stub proxy round-trips an envelope into `ctx.ai.writeTask` |
| 3 | The tab strip: Propose / Diff / Source / Run | A user goes goal → plan → script → layer without the Run button |
| 4 | `ai_used` in the run's result item, rail tag, Layer panel mark | The E2E row above, plus a run with `ai_used: true` showing its tag |

Slice 1 is the contract; 2–4 are the feature. Nothing ships that requires a key to be *useful* — only to be
`is_ai: true`.

### The byte ceiling

A reply longer than `MAX_ENVELOPE_CHARS` (16 000 characters) is refused before it is parsed
(`reason: "too-large"`). A runaway generation must cost a refusal, not a parse of a megabyte — and
the cap is checked on the raw text, so no marker scanning or JSON parsing happens first.

## 11. What shipping changed

Two mechanism details settled during the build, both narrower than the sketch above:

- **The panel is its own Plan panel beside Explorer**, not a tab strip inside the Explorer panel.
  One panel shape, no nested panels — the same rule the rest of the left column follows.
- **Provenance is one optional flag** on the `result` and `layer` messages (`aiUsed` / `ai`), set by the
  worker where it knows the answer and never re-derived on the page. The Layer panel shows it as a
  separate `ai` badge beside the data `provenance` badge: where pixels came from and who wrote the
  script that made them are different questions, and merging them would make the `stac`/`local`
  badge mean two things at once.

## 12. Gate checklist — what the code enforces

| Rule | Where it lives | Proven by |
| --- | --- | --- |
| Deployment switch beats everything | `src/ai/policy.ts` order | `tests/ai.test.ts` "puts the deployment switch above everything else" |
| No proxy → no request | same, `not-configured` | "refuses without calling fetch when the gate is closed" |
| Secure origin only (https / localhost) | `isSecureOrigin` | policy tests incl. `127.0.0.1` and `[::1]` |
| Session consent, per tab session | `readConsent` / `setConsent`, `sessionStorage` | policy tests |
| The page never holds a key | gate + `thin-backend.md` §7 | by construction: no key in `config.json`, none in the bundle |
| Model text cannot name a non-allowlisted tool | `decodeEnvelope(…, isToolId)` + `V1_TOOLS` | "unknown-tool" decode tests |
| A plan step is human-approved before it runs | Diff → Source → Run | `tests/ai-plan.spec.ts` |
| A runaway reply is refused unread | `MAX_ENVELOPE_CHARS` | "refuses an oversized reply without reading past the cap" |

Two rules stay on the proxy's side of the line, because the page cannot enforce them: the provider key and the
per-user budget (`docs/thin-backend.md` §7).

**Prompt injection.** The threat is a page or document that tells the model to emit steps; the defence is not
a filter, it is the allowlist plus a human between the plan and the run. A plan may only name `V1_TOOLS`, an
undecodable reply is shown as text and never executed, and every model plan lands in an editable textarea before
it can run. The eval set (§10) therefore scores *refusals and decodes*, not "did the model resist".
