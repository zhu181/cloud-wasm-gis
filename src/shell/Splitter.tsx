// A drag handle between two panes. Two orientations, one behaviour: pointer
// drag reports a *delta* (the caller decides what to clamp), and the arrow keys
// do the same in 16 px steps so the layout is reachable without a mouse.

import { useRef } from "react";

const KEY_STEP = 16;

export interface SplitterProps {
  /** "vertical" = the handle runs top-to-bottom, moving horizontally (a column
   *  divider). "horizontal" = a row divider, moving vertically. */
  orientation: "vertical" | "horizontal";
  /** What the divider does, for a screen reader ("Resize the script panel"). */
  label: string;
  onDelta: (delta: number) => void;
  testId?: string;
}

export function Splitter({ orientation, label, onDelta, testId }: SplitterProps) {
  const drag = useRef<{ pointer: number; last: number } | null>(null);
  const horizontal = orientation === "horizontal";

  return (
    <div
      className={`splitter splitter-${orientation}`}
      role="separator"
      aria-orientation={horizontal ? "horizontal" : "vertical"}
      aria-label={label}
      tabIndex={0}
      data-testid={testId}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        drag.current = {
          pointer: event.pointerId,
          last: horizontal ? event.clientY : event.clientX,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (state === null || state.pointer !== event.pointerId) return;
        const now = horizontal ? event.clientY : event.clientX;
        const delta = now - state.last;
        if (delta === 0) return;
        state.last = now;
        onDelta(delta);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const back = horizontal ? "ArrowUp" : "ArrowLeft";
        const forward = horizontal ? "ArrowDown" : "ArrowRight";
        if (event.key === back) onDelta(-KEY_STEP);
        else if (event.key === forward) onDelta(KEY_STEP);
        else return;
        event.preventDefault();
      }}
    />
  );
}
