// Plan → script. The Diff tab is read-only; this renderer is what the Source
// tab shows, and what the user edits before a Run. Nothing model-generated
// reaches the evaluator except through this text and a human click (design §8).

import type { AiPlan } from "../editor/ctx.d.ts";

/** One `ctx.run` per step, results returned together so the run has a value. */
export function planToScript(plan: AiPlan, provenance: "model" | "naked"): string {
  const lines: string[] = [
    `// ${provenance === "model" ? "Written by a model — read it before you run it." : "Written locally — nothing was sent anywhere."}`,
    `// Plan: ${plan.title}`,
    "",
  ];
  const names = plan.steps.map((_step, i) => `step${i + 1}`);
  plan.steps.forEach((step, i) => {
    const args = JSON.stringify(step.args ?? {});
    const note = step.note === undefined ? "" : ` // ${step.note}`;
    lines.push(`const ${names[i]} = await ctx.run(${JSON.stringify(step.tool)}, ${args});${note}`);
  });
  lines.push("", `return { plan: ${JSON.stringify(plan.title)}, steps: [${names.join(", ")}] };`);
  return lines.join("\n");
}
