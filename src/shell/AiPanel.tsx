// The plan surface (docs/design/ai-tools.md §7): Propose | Diff | Source | Run.
// One panel, four questions. `is_ai` appears in exactly one place — the Run
// tab's line — because that is where a reader decides whether to trust a number.

import { useState } from "react";
import type { AiResult } from "../editor/ctx.d.ts";
import type { BBox } from "../worker/protocol.ts";
import { proposePlan, REASON_TEXT, type ProposeReason } from "../ai/plan.ts";
import { readConsent, setConsent } from "../ai/policy.ts";
import { planToScript } from "../ai/script.ts";
import { MAX_GOAL_CHARS } from "../ai/envelope.ts";
import { Panel } from "./Panel.tsx";

export interface AiPanelProps {
  aoi: BBox | null;
  backendUrl: string | null;
  running: boolean;
  /** Puts the generated script in the editor without running it. */
  onInsert: (script: string) => void;
  /** Runs the generated script (the same path as the Run button). */
  onRun: (script: string) => void;
}

type Tab = "propose" | "diff" | "source" | "run";

const TABS: { id: Tab; label: string }[] = [
  { id: "propose", label: "Propose" },
  { id: "diff", label: "Diff" },
  { id: "source", label: "Source" },
  { id: "run", label: "Run" },
];

/** Degrees, two places: enough to recognise a drawn box, not a false precision. */
function boxText(bbox: BBox): string {
  const [w, s, e, n] = bbox;
  return `${w.toFixed(2)}, ${s.toFixed(2)} → ${e.toFixed(2)}, ${n.toFixed(2)}`;
}

export function AiPanel({ aoi, backendUrl, running, onInsert, onRun }: AiPanelProps) {
  const [tab, setTab] = useState<Tab>("propose");
  const [goal, setGoal] = useState("");
  const [result, setResult] = useState<AiResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [consented, setConsented] = useState(() => readConsent());
  const [script, setScript] = useState("");
  const [copied, setCopied] = useState(false);

  const reason = (result?.reason ?? null) as ProposeReason | null;

  async function propose(): Promise<void> {
    if (aoi === null || busy) return;
    setBusy(true);
    try {
      const next = await proposePlan(
        { bbox: aoi, goal },
        {
          origin: typeof location === "undefined" ? "" : location.origin,
          backendUrl,
          consented,
        },
      );
      setResult(next);
      const plan = next.plan ?? next.naked;
      setScript(planToScript(plan, next.is_ai ? "model" : "naked"));
      setTab("diff");
    } finally {
      setBusy(false);
    }
  }

  function allow(): void {
    setConsent(true);
    setConsented(true);
  }

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(script);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false); // no clipboard permission: the textarea is selectable
    }
  }

  const plan = result?.plan ?? result?.naked ?? null;

  return (
    <Panel title="Plan">
      <div className="ai-tabs" role="tablist" aria-label="Plan">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            className="ai-tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* The verdict lives below the tabs, not inside one: it explains why the
          plan you are looking at is the plan you are looking at, on any tab. */}
      {reason !== null && reason !== "decode" && (
        <p className="ai-verdict" data-testid="ai-verdict">
          {REASON_TEXT[reason]}
        </p>
      )}

      {tab === "propose" && (
        <div className="rows">
          <label className="ai-goal">
            <span>Goal</span>
            <input
              value={goal}
              maxLength={MAX_GOAL_CHARS}
              placeholder="burn scar last August"
              onChange={(e) => setGoal(e.currentTarget.value)}
            />
          </label>
          <p className="ai-hint">
            {aoi === null
              ? "Draw a box on the map first — a plan needs an area."
              : `Area: ${boxText(aoi)}`}
          </p>
          <button type="button" disabled={aoi === null || busy} onClick={() => void propose()}>
            {busy ? "Asking…" : "Propose a plan"}
          </button>
          {reason !== null && reason !== "decode" && (
            <p className="ai-verdict">{REASON_TEXT[reason]}</p>
          )}
          {reason === "no-consent" && !consented && (
            <button type="button" className="quiet" onClick={allow}>
              Allow AI for this session
            </button>
          )}
        </div>
      )}

      {tab === "diff" && (
        <div className="rows">
          {plan === null ? (
            <p className="ai-hint">Nothing proposed yet. Start on the Propose tab.</p>
          ) : (
            <>
              {result?.is_ai === true ? (
                <p className="ai-hint">Proposed by a model — {plan.steps.length} steps.</p>
              ) : (
                <p className="ai-hint">Built locally — no model was asked.</p>
              )}
              <table className="ai-steps">
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Tool</th>
                    <th scope="col">Args</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.steps.map((step, i) => (
                    <tr key={`${i}-${step.tool}`}>
                      <td>{i + 1}</td>
                      <td>
                        <code>{step.tool}</code>
                        {step.note !== undefined && <span className="ai-note">{step.note}</span>}
                      </td>
                      <td>
                        <code>{JSON.stringify(step.args)}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {reason === "decode" && result !== null && (
                <pre className="ai-envelope">{result.envelope}</pre>
              )}
            </>
          )}
        </div>
      )}

      {tab === "source" && (
        <div className="rows">
          <label className="ai-hint" htmlFor="ai-source">
            The script this plan becomes. Edit it, then insert or run.
          </label>
          <textarea
            id="ai-source"
            className="ai-source"
            value={script}
            spellCheck={false}
            onChange={(e) => setScript(e.currentTarget.value)}
          />
          <div className="ai-actions">
            <button type="button" disabled={script.trim() === ""} onClick={() => onInsert(script)}>
              Insert into editor
            </button>
            <button type="button" className="quiet" onClick={() => void copy()}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}

      {tab === "run" && (
        <div className="rows">
          <p className="ai-hint">
            {result === null
              ? "Nothing to run yet."
              : result.is_ai
                ? "written by a model"
                : "written locally"}
          </p>
          <button
            type="button"
            disabled={script.trim() === "" || running}
            onClick={() => onRun(script)}
          >
            {running ? "Running…" : "Run this script"}
          </button>
        </div>
      )}
    </Panel>
  );
}
