// The rail's opening line is the only thing that tells an agent-triggered run
// from a human one, so pin the exact wording here.

import { describe, expect, it } from "vite-plus/test";
import { runInitiatorLine } from "../src/shell/run-initiator.ts";

describe("runInitiatorLine", () => {
  it("names the tool when an agent tool starts the run", () => {
    expect(runInitiatorLine({ kind: "agent", tool: "run_script" })).toBe(
      "run started by run_script (agent)",
    );
  });

  it("says the Run button when a human starts the run from it", () => {
    expect(runInitiatorLine({ kind: "button" })).toBe("run started from the Run button");
  });

  it("says the Explorer when a human starts the run from it", () => {
    expect(runInitiatorLine({ kind: "explorer" })).toBe("run started from the Explorer");
  });

  it("leaves the two human lines apart from the agent line", () => {
    expect(runInitiatorLine({ kind: "button" })).not.toBe(runInitiatorLine({ kind: "explorer" }));
    expect(runInitiatorLine({ kind: "button" })).not.toBe(
      runInitiatorLine({ kind: "agent", tool: "run_script" }),
    );
  });
});
