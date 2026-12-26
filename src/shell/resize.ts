// Sizing rules for the workspace splitters. Pure so they can be tested without
// a DOM: the drag handler only decides *when* to call these.

/** The editor never gets smaller than this, whatever a panel below wants. */
export const EDITOR_MIN_PX = 320;
/** A panel column narrower than this cannot show a Monaco gutter and a row. */
export const PANEL_MIN_PX = 320;
/** The panel area never collapses below this — two collapsed panel headers.
 *  Without it a drag could hand the editor the whole column and leave the
 *  panels 0px tall, which is the page-scroll bug in another coat. */
export const PANEL_MIN_HEIGHT_PX = 64;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Editor height inside the left column: floor at the minimum, ceiling at the
 *  column's available height minus the fixed chrome below it (bar, rail,
 *  splitter) so the panels always keep a scroll region. The ceiling is a
 *  measured number, not a viewport percentage: 70vh ignores the chrome, and on
 *  a short window the editor could then fill the column and collapse the
 *  panels to 0px — the whole-page scroll comes back. */
export function clampEditorHeight(px: number, availablePx: number): number {
  return clamp(px, EDITOR_MIN_PX, Math.round(availablePx) - PANEL_MIN_HEIGHT_PX);
}

/** Left column width: never narrower than a panel, never wider than 70% of the
 *  workspace, so the map keeps a usable area at any window size. */
export function clampLeftWidth(px: number, workspacePx: number): number {
  return clamp(px, PANEL_MIN_PX, Math.round(workspacePx * 0.7));
}
