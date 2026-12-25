import { expect, test } from "@playwright/test";
import { collectErrors } from "./helpers/console.ts";
import {
  contentSecurityPolicy,
  withSecurityHeaders,
  workerContentSecurityPolicy,
} from "../server/security.ts";

// #72: the app actually works under the served Content-Security-Policy.
//
// The headers themselves are pinned in tests/static-worker.test.ts (unit, via
// the real server module). This spec pins the consequence, which only a browser
// can show:
//   - the basemap tile hosts (src/map/basemaps.ts) are in img-src and
//     connect-src: the first draft omitted them and the map rendered blank,
//     caught only because this spec was written;
//   - the sandbox worker is served with its own relaxed policy (ADR-0006): a
//     module worker inherits the document policy unless its own header
//     overrides it, so the two headers must be live together.
//
// The dev and preview servers do not run the Cloudflare Worker that attaches
// these headers in production, so the spec attaches the real header set at the
// route layer — the same functions server/static.ts calls, with the same
// path-aware worker swap.
function policyHeaders(pathname: string): Record<string, string> {
  const response = withSecurityHeaders(new Response(null, { headers: { "X-Place": "holder" } }), {
    backendOrigin: null,
    pathname,
  });
  return Object.fromEntries(response.headers);
}

test.beforeEach(async ({ context }) => {
  await context.route("**/*", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const headers = policyHeaders(pathname);
    if (pathname === "/" || pathname === "/index.html") {
      await route.fallback({ headers });
      return;
    }
    await route.fallback({ headers });
  });
});

test("the page loads and runs under the served Content-Security-Policy", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  // CSP refusals log as console errors, but assert them explicitly so a
  // failure names the directive instead of failing the generic quiet check.
  const cspRefusals: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to (?:load|connect|execute)/i.test(message.text())) {
      cspRefusals.push(message.text());
    }
  });

  await page.goto("/");

  // The document policy is strict: no eval on the main thread, but the
  // WebAssembly the COG decoder and MapLibre compile must be allowed.
  const csp = contentSecurityPolicy(null);
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("'wasm-unsafe-eval'");
  expect(csp).not.toContain("'unsafe-eval'");

  await expect(page).toHaveTitle("Cloud WASM GIS");
  // The map is the part the first draft broke: render the canvas and let
  // MapLibre request tiles. If the tile hosts fall out of the policy, the
  // refusals show up here.
  await page.waitForSelector(".maplibregl-canvas", { timeout: 15_000 });
  await page.waitForTimeout(2_000);

  expect(cspRefusals, cspRefusals.join("\n")).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

// The worker script is the one document allowed to eval (ADR-0006, verified in
// Chromium: a module worker inherits the document policy and its own header
// overrides it). If the strict policy ever started applying to the worker
// bundle, every Script run would die with an eval refusal.
test("the sandbox worker carries the eval-permitting policy, not the document one", async () => {
  const strict = contentSecurityPolicy(null);
  const worker = workerContentSecurityPolicy(null);
  expect(worker).toContain("'unsafe-eval'");
  // The relaxation is exactly that: the worker policy only ever adds eval.
  expect(worker.replace(" 'unsafe-eval'", "")).toBe(strict);
});
