// Sizing rules for the workspace splitters. Pure so they can be tested without
// a DOM: the drag handler only decides *when* to call these.

/** The editor never gets smaller than this, whatever a panel below wants. */
export const EDITOR_MIN_PX = 320;
/** A panel column narrower than this cannot show a Monaco gutter and a row. */
export const PANEL_MIN_PX = 320;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Editor height inside the left column: floor at the minimum, ceiling at 70%
 *  of the viewport so the panels below always keep a scroll region. */
export function clampEditorHeight(px: number, viewportPx: number): number {
  return clamp(px, EDITOR_MIN_PX, Math.round(viewportPx * 0.7));
}

/** Left column width: never narrower than a panel, never wider than 70% of the
 *  workspace, so the map keeps a usable area at any window size. */
export function clampLeftWidth(px: number, workspacePx: number): number {
  return clamp(px, PANEL_MIN_PX, Math.round(workspacePx * 0.7));
}
