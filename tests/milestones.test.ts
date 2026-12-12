// The header milestones strip says what it means (design/run-rail.md §2.5,
// issue #28). The strip used to carry a `detail` span and a `status` rule that
// CSS hid with `display: none`, leaving a row of bare `M1 M2 M3`.
//
// Read as text, like design-tokens.test.ts: the rule is about what the markup
// carries and what the stylesheet hides, and both files are small. The rendered
// contract (three listitems, "Star chain" visible) belongs to smoke.spec.ts.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const CSS = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
const APP = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

/** Every `{ selector, body }` pair in the stylesheet, media-query nested rules included. */
function rules(css: string): { selector: string; body: string }[] {
  const found: { selector: string; body: string }[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    if (selector.startsWith("@")) continue;
    found.push({ selector, body: match[2] });
  }
  return found;
}

/** The `.milestones` list markup in App.tsx. */
function strip(): string {
  const match = /<ul className="milestones">([\s\S]*?)<\/ul>/.exec(APP);
  expect(match, "src/App.tsx has no .milestones list").not.toBeNull();
  return match?.[1] ?? "";
}

/** The `milestones` data array in App.tsx. */
function data(): string {
  const match = /const milestones = \[([\s\S]*?)\];/.exec(APP);
  expect(match, "src/App.tsx has no milestones array").not.toBeNull();
  return match?.[1] ?? "";
}

describe("milestones strip", () => {
  it("hides none of the content its markup carries", () => {
    const hidden = rules(CSS)
      .filter((rule) => /\.milestones\b/.test(rule.selector))
      .filter((rule) => /display:\s*none/.test(rule.body))
      .map((rule) => rule.selector);
    expect(hidden, `selectors hiding milestone content: ${hidden.join(", ")}`).toEqual([]);
  });

  it("leaves no dead .detail or .status selector behind", () => {
    const dead = rules(CSS)
      .filter((rule) => /\.milestones\b[^{]*\.(detail|status)\b/.test(rule.selector))
      .map((rule) => rule.selector);
    expect(dead, `dead milestone selectors: ${dead.join(", ")}`).toEqual([]);
  });

  it("renders the id and the name together in one list item", () => {
    const markup = strip();
    expect(markup).toMatch(/\{milestone\.id\}/);
    expect(markup).toMatch(/\{milestone\.title\}/);
    // Nothing in the item may be carried but withheld: no detail, no status.
    expect(markup).not.toMatch(/className="(detail|status)"/);
    expect(markup).not.toMatch(/milestone\.(detail|status)/);
  });

  it("lists only what the strip shows: a name per id", () => {
    const entries = data();
    expect(entries).not.toMatch(/\bdetail:/);
    expect(entries).not.toMatch(/\bstatus:/);
    expect(entries.match(/\bid:/g)?.length).toBe(3);
    expect(entries.match(/\btitle:/g)?.length).toBe(3);
  });
});
