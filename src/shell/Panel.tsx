// One panel shape for the whole left column: a heading, an optional count, and
// a body that collapses. Before this, every panel was a bare <section> and a
// growing panel simply stole height from the editor.

import { useState, type ReactNode } from "react";

export interface PanelProps {
  title: string;
  /** Rendered beside the title when non-zero — "3 scenes", "2 layers". */
  count?: number;
  /** Start collapsed. Panels that state the next step start open. */
  defaultOpen?: boolean;
  testId?: string;
  /** Extra class for panels that live outside the column (the run rail). */
  className?: string;
  /** Controls that belong on the summary row (Scenes' download, issue #36). */
  actions?: ReactNode;
  children: ReactNode;
}

export function Panel({
  title,
  count,
  defaultOpen = true,
  testId,
  className,
  actions,
  children,
}: PanelProps) {
  const [open, setOpen] = useState(defaultOpen);
  const heading = title.toLowerCase();

  return (
    <details
      className={className === undefined ? "panel" : `panel ${className}`}
      open={open}
      data-testid={testId}
      data-open={open ? "true" : "false"}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="panel-summary">
        <span className="panel-title">{title}</span>
        {count !== undefined && count > 0 ? (
          <span className="panel-count" data-testid={testId ? `${testId}-count` : undefined}>
            {count}
          </span>
        ) : null}
        {actions}
        <span className="sr-only">{open ? `Collapse ${heading}` : `Expand ${heading}`}</span>
      </summary>
      <div className="panel-body">{children}</div>
    </details>
  );
}
