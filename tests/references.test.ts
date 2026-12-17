// The header's References popover and the README's `## References` are the same
// nine URLs (issue #53): one set of references stated twice, for the reader on
// the page and the reader in the repo. Reading both files as text is
// deliberate — the guard is that the two lists agree, not that either is parsed.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** Every absolute URL in a slice of text, in the order it appears. */
function urls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s)`<>"']+/g)].map((match) => match[0]);
}

function readmeReferences(): string[] {
  const readme = read("README.md");
  const start = readme.indexOf("## References");
  expect(start, "README.md has no `## References` section").toBeGreaterThan(-1);
  const section = readme.slice(start);
  const end = section.indexOf("\n## ", 1);
  // The section's own relative links (`docs/adr/`, `GLOSSARY.md`) carry no
  // scheme, so they never enter the comparison.
  return urls(end === -1 ? section : section.slice(0, end));
}

function headerReferences(): string[] {
  const app = read("src/App.tsx");
  const start = app.indexOf("const references = [");
  expect(start, "src/App.tsx has no `references` list").toBeGreaterThan(-1);
  const end = app.indexOf("\n];", start);
  expect(end, "the `references` list is not closed").toBeGreaterThan(start);
  return urls(app.slice(start, end));
}

describe("the header's References and the README's", () => {
  it("are the same nine URLs, in the same order", () => {
    const fromReadme = readmeReferences();
    expect(fromReadme).toHaveLength(9);
    expect(headerReferences()).toEqual(fromReadme);
  });
});
