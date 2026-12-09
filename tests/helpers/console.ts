import type { Page } from "@playwright/test";

/**
 * Basemap tile failures are not the page's errors.
 *
 * `docs/acceptance.md` §2 excludes basemap tile fetches from the measured chain
 * for the same reason: they are a third party on an uncontrolled network. On a
 * network that throttles or blocks `tile.openstreetmap.org`, map tiles fail and
 * MapLibre logs `AJAXError: Failed to fetch (0): https://tile.openstreetmap.org/…`,
 * which used to fail the "quiet console" assertion in `smoke` and `star-chain`
 * on such machines (seen on the author's network, 2026-12-09). Everything else —
 * including any failure from our own code — still fails the spec.
 */
const BASEMAP_TILE = /(?:^|\/\/)tile\.openstreetmap\.org\//;

/** Attach console-error and page-error collectors to a page. */
export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    // Chromium's resource failures carry the URL only in the location, not in
    // the text, so check both before accepting an error.
    const where = message.location()?.url ?? "";
    if (BASEMAP_TILE.test(text) || BASEMAP_TILE.test(where)) return;
    // `config.json` 404 is the documented "no backend configured" answer
    // (ADR-0011): the browser logs every 404 fetch as a console error, but the
    // specs that assert the absent-backend path expect exactly this one.
    if (/\b404\b/.test(text) && /\/config\.json$/.test(where)) return;
    errors.push(text);
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}
