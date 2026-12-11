// The design contract for `src/index.css`, enforced instead of remembered:
// one token block, no colour literals in components, no text below 12px, and
// measured contrast rather than assumed contrast (design/run-rail.md §2.3).
//
// Reading the stylesheet as text is deliberate. A CSS-intest parser would need
// a dependency to check a rule that is about spelling, and the file is small.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const CSS = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");

/** The `:root` block, which is the only place a colour literal may appear. */
function rootBody(css: string): string {
  const match = /:root\s*\{([\s\S]*?)\}/.exec(css);
  expect(match, "src/index.css has no :root block").not.toBeNull();
  return match?.[1] ?? "";
}

function tokens(css: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, name, value] of rootBody(css).matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    found.set(name, value.trim());
  }
  return found;
}

function channel(value: number): number {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const digits = hex.replace("#", "");
  const full =
    digits.length === 3
      ? digits
          .split("")
          .map((digit) => digit + digit)
          .join("")
      : digits;
  const [r, g, b] = [0, 2, 4].map((at) => channel(Number.parseInt(full.slice(at, at + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe("design tokens", () => {
  it("defines every colour the components ask for", () => {
    const declared = tokens(CSS);
    // Only fallback-less `var(--x)` usages: `var(--left-width, …)` is set inline
    // by App.tsx and is deliberately not a :root default.
    const used = new Set([...CSS.matchAll(/var\(--([\w-]+)\)/g)].map(([, name]) => name));
    const missing = [...used].filter((name) => !declared.has(name));
    expect(missing, `var(--…) without a :root definition: ${missing.join(", ")}`).toEqual([]);
  });

  it("keeps colour literals in the :root block, nowhere else", () => {
    const stripped = CSS.replace(rootBody(CSS), "").replace(/\/\*[\s\S]*?\*\//g, "");
    const literals = [...stripped.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(([hex]) => hex);
    expect(literals, `raw colours outside :root: ${literals.join(", ")}`).toEqual([]);
  });

  it("never sets text below the 12px floor", () => {
    const sizes: { at: string; px: number }[] = [];
    for (const match of CSS.matchAll(/font-size:\s*([\d.]+)(rem|px|em)/g)) {
      sizes.push({
        at: match[0],
        px: match[2] === "px" ? Number(match[1]) : Number(match[1]) * 16,
      });
    }
    for (const match of CSS.matchAll(/font:\s*([\d.]+)(rem|px)/g)) {
      sizes.push({ at: match[0], px: Number(match[1]) * 16 });
    }
    const small = sizes.filter((size) => size.px < 12);
    expect(
      small.map((size) => size.at),
      "text under 12px",
    ).toEqual([]);
  });
});

describe("token contrast", () => {
  // Pairs the components actually put on top of each other. WCAG 2.2 AA: 4.5:1
  // for body text. A pair that fails must be fixed, or removed from this list
  // with the component that uses it.
  const pairs: [string, string][] = [
    ["text", "bg"],
    ["text", "panel"],
    ["text", "border"],
    ["text", "surface-sunken"],
    ["muted", "bg"],
    ["muted", "panel"],
    ["on-primary", "primary"],
    ["danger", "bg"],
    ["ok", "panel"],
  ];

  it.each(pairs)("--%s on --%s reaches 4.5:1", (foreground, background) => {
    const declared = tokens(CSS);
    const fg = declared.get(foreground);
    const bg = declared.get(background);
    expect(fg, `--${foreground} is not declared`).toBeDefined();
    expect(bg, `--${background} is not declared`).toBeDefined();
    expect(ratio(fg ?? "", bg ?? "")).toBeGreaterThanOrEqual(4.5);
  });
});

function ratio(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
