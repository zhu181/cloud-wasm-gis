import { describe, expect, it } from "vite-plus/test";
import {
  EDITOR_MIN_PX,
  PANEL_MIN_PX,
  clampEditorHeight,
  clampLeftWidth,
} from "../src/shell/resize.ts";

describe("splitter sizing", () => {
  it("never shrinks the editor below its floor, even on a short window", () => {
    expect(clampEditorHeight(100, 400)).toBe(EDITOR_MIN_PX);
    expect(clampEditorHeight(0, 200)).toBe(EDITOR_MIN_PX);
  });

  it("caps the editor at 70% of the viewport so panels keep a scroll region", () => {
    expect(clampEditorHeight(5000, 1000)).toBe(700);
    expect(clampEditorHeight(600, 1000)).toBe(600);
  });

  it("keeps the left column between a panel's width and 70% of the workspace", () => {
    expect(clampLeftWidth(100, 1400)).toBe(PANEL_MIN_PX);
    expect(clampLeftWidth(5000, 1400)).toBe(980);
    expect(clampLeftWidth(600, 1400)).toBe(600);
  });

  it("does not invert its bounds when the workspace is narrower than the floor", () => {
    // A 300 px workspace cannot honour a 320 px floor; the floor wins so the
    // map, not the editor, gives way.
    expect(clampLeftWidth(200, 300)).toBe(PANEL_MIN_PX);
    expect(clampEditorHeight(200, 200)).toBe(EDITOR_MIN_PX);
  });
});
