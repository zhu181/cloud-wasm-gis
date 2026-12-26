import { expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// #84's topology, as a file that cannot drift: the public origin is written
// only by a push to main, and a pull request gets a preview Worker instead.
//
// This is a test rather than a review note because the mistake is silent and
// expensive — adding `pull_request:` to the triggers without a guard on the
// `deploy` job runs the production deploy on every PR, and the only symptom is
// a wrong deployment on a branch nobody looked at.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(root, ".github", "workflows", "deploy.yml"), "utf8");

/** The jobs block, split into per-job bodies by their two-space indentation. */
function jobs(): Map<string, string> {
  const body = workflow.slice(workflow.indexOf("\njobs:"));
  const found = new Map<string, string>();
  const starts = [...body.matchAll(/^ {2}([a-z][a-z-]*):$/gm)];
  for (const [index, match] of starts.entries()) {
    const end = starts[index + 1]?.index ?? body.length;
    found.set(match[1], body.slice(match.index!, end));
  }
  return found;
}

test("the production deploy is a push-to-main job, never a pull-request one", () => {
  expect(workflow).toMatch(/^on:\n(?:.*\n)*? {2}push:/m);
  expect(workflow).toMatch(/^ {2}pull_request:$/m);
  const deploy = jobs().get("deploy");
  expect(deploy, "deploy.yml has no `deploy` job").toBeDefined();
  expect(deploy).toMatch(/if: .*github\.event_name != 'pull_request'/);
});

test("a pull request publishes a preview deployment of the real Worker, not the public origin", () => {
  const preview = jobs().get("preview");
  expect(preview, "deploy.yml has no `preview` job").toBeDefined();
  expect(preview).toContain("github.event_name == 'pull_request'");
  // `wrangler preview` on the real Worker — the same assets, bindings and rate
  // limiter as production, under a per-PR hostname.
  expect(preview).toContain("wrangler preview");
  expect(preview).toContain("--worker-name cloud-wasm-gis");
  // The sticky comment must point at the stable per-PR URL (first line
  // wrangler prints), not the immutable per-commit one (second line).
  expect(preview).toContain("| head -1");
  // A PR must not run the production deploy.
  expect(preview).not.toContain("wrangler deploy");

  const assetsConfig = readFileSync(join(root, "wrangler.assets.toml"), "utf8");
  // A preview must not be reachable at the public hostname: the custom domain
  // is production-only, and the preview hostname comes from preview URLs.
  expect(assetsConfig).toContain("preview_urls = true");
  expect(assetsConfig).toContain("custom_domain = true");
  // wrangler refuses `preview` without a previews block.
  expect(assetsConfig).toMatch(/^\[previews\]$/m);
});
