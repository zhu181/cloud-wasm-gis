// The run rail: output from the run in flight, pinned under the editor. It used
// to be the last item in a scrolling column, which is the worst place for the
// only diagnostic text on the page — you had to scroll past five panels to read
// the error you were already looking at.

import { useEffect, useRef, useState } from "react";
import { Panel } from "./Panel.tsx";

export interface RunRailProps {
  logs: string[];
  /** The last run's plan came from the model (design/ai-tools.md §5). */
  aiUsed?: boolean;
}

/** Follow the tail only while the reader is already at it. */
const AT_BOTTOM_PX = 8;

export function RunRail({ logs, aiUsed = false }: RunRailProps) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  useEffect(() => {
    const pre = preRef.current;
    if (pre === null || !atBottom) return;
    pre.scrollTop = pre.scrollHeight;
  }, [logs, atBottom]);

  return (
    <Panel title="Run output" count={logs.length} testId="console" className="run-rail">
      {aiUsed && (
        <p className="ai-hint" data-ai="true">
          This run included a model-written plan.
        </p>
      )}
      <pre
        ref={preRef}
        data-empty={logs.length === 0 ? "true" : "false"}
        onScroll={(event) => {
          const element = event.currentTarget;
          setAtBottom(
            element.scrollHeight - element.scrollTop - element.clientHeight < AT_BOTTOM_PX,
          );
        }}
      >
        {logs.length === 0 ? "Run a script: its output lands here." : logs.join("\n")}
      </pre>
    </Panel>
  );
}
