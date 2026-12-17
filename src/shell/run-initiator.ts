// Who started a Run, so the rail's opening line tells a human-triggered run
// apart from an agent-triggered one (GLOSSARY "Run": the Run button, the
// Explorer, a Job resume, or an Agent tool). The rail shows every Run's
// transcript, and the same console holds both kinds side by side.
//
// "resume" is not in the union yet: the only Job resume path writes a script
// into the editor (App's JobPanel onResume) and never starts a Run itself, so
// there is no resume to tag — a placeholder would be a lie.

/** A human, or the tool that ran it for the agent. */
export type RunInitiator =
  | { kind: "button" }
  | { kind: "explorer" }
  | { kind: "agent"; tool: string };

/** The rail's opening line, in the rail's own plain-text register. */
export function runInitiatorLine(initiator: RunInitiator): string {
  switch (initiator.kind) {
    case "button":
      return "run started from the Run button";
    case "explorer":
      return "run started from the Explorer";
    case "agent":
      return `run started by ${initiator.tool} (agent)`;
  }
}
