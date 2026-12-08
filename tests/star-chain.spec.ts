import { expect, test } from "@playwright/test";

/**
 * Star-chain smoke: bbox → Sentinel-2 → COG → NDVI → layer present (M1).
 *
 * ── BLOCKED ON M1 UI ─────────────────────────────────────────────────────────
 * The M1 UI does not exist yet, so the whole suite below is skipped. When M1
 * lands, change the single word `test.describe.skip` below to `test.describe`
 * — nothing else needs to change — and the spec runs as written.
 *
 * ── data-testid contract (what M1 must ship) ────────────────────────────────
 * This spec asserts ONLY against the ids below; no text or CSS selectors.
 *
 *   data-testid="map"             MapLibre mount; bbox is drawn on its canvas.
 *   data-testid="draw-bbox"       Activates bbox draw mode on the map.
 *   data-testid="stac-results"    Container for search results after a bbox.
 *   data-testid="stac-result"     One row per result; carries `data-item-id`
 *                                 and `data-cloud-cover`; click selects the
 *                                 item for the run.
 *   data-testid="script-editor"   Monaco mount, preloaded with the star-chain
 *                                 sample script (search → window → NDVI →
 *                                 ctx.map.addLayer) on first load.
 *   data-testid="run-button"      Sends the editor's script to the worker
 *                                 (the `run` message); disabled while a run
 *                                 is active (worker-protocol §2).
 *   data-testid="run-error"       Rendered only on a terminal `error`
 *                                 message; absent (count 0) on success.
 *   data-testid="layer-panel"     Main-thread layer registry view.
 *   data-testid="layer-item"      One row per acked layer; carries `data-name`
 *                                 and `data-provenance` ("local" for NDVI).
 *
 * ── no-flake waiting strategy ───────────────────────────────────────────────
 * Every network fetch in this chain is a real one (Element84 STAC + S3 COG),
 * and the spike showed S3 reads are TTFB-dominated and wildly variable
 * (5–98 s on a corporate link — `spike/byte-to-layer/evidence/timings.json`).
 * So, following `spike/byte-to-layer/screenshot.mjs`:
 *
 *   - `page.goto` with the default `load` is enough; readiness is asserted on
 *     explicit state, not on elapsed time.
 *   - Every stage awaits an observable: `expect.poll` on the layer panel /
 *     result rows, `toHaveCount`/`toBeVisible` with explicit generous
 *     timeouts. There are NO fixed sleeps (`waitForTimeout` is never used).
 *   - Per-stage timeouts are generous and independent: search 60 s, the run
 *     (COG fetch + NDVI + addLayer) 240 s, layer appearance 30 s after the
 *     run resolves. Total test budget 300 s via `test.setTimeout`.
 *   - Layer presence is asserted on the layer registry panel (main-thread
 *     state, worker-protocol §3) — never by sampling map pixels.
 *   - The page must produce no console errors and no pageerrors; both are
 *     captured up front like `tests/smoke.spec.ts` does.
 *
 * The 2-second budget is deliberately NOT asserted here: CI runner egress to
 * S3 is uncontrolled (the spike measured 98 s), so the budget is a manual,
 * reference-machine measurement — see `docs/acceptance.md` §2. This spec does
 * print the measured duration so a manual run yields the evidence for free.
 */
test.describe.skip("star chain (M1) — blocked on M1 UI", () => {
  test("bbox → Sentinel-2 → COG → NDVI → layer present", async ({ page }) => {
    test.setTimeout(300_000);

    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    await page.goto("/");

    // Stage 1 — draw a bbox and let the STAC search run (real Element84 fetch).
    await page.getByTestId("draw-bbox").click();
    const map = page.getByTestId("map");
    const box = await map.boundingBox();
    if (!box) throw new Error("map canvas has no bounding box");
    // Drag a small AOI near the centre of the map canvas.
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.55, { steps: 8 });
    await page.mouse.up();

    await expect(page.getByTestId("stac-result").first()).toBeVisible({ timeout: 60_000 });

    // Pick the first (cloud-free-ordered) Sentinel-2 item.
    await page.getByTestId("stac-result").first().click();

    // Stage 2 — run the star-chain sample script: COG window reads (red/nir),
    // NDVI in JS, ctx.map.addLayer. This awaits a real S3 COG fetch, so the
    // timeout is the most generous stage in the spec.
    const runStarted = Date.now();
    await page.getByTestId("run-button").click();

    // Success is: a layer row in the registry, provenance "local", no terminal
    // error. Both branches of the worker's terminal message are covered.
    const layer = page
      .getByTestId("layer-item")
      .filter({ hasText: "NDVI" })
      .filter({ has: page.locator('[data-provenance="local"]') });
    await expect(layer.first()).toBeVisible({ timeout: 240_000 });
    const runMs = Date.now() - runStarted;

    await expect(page.getByTestId("run-error")).toHaveCount(0);
    expect(consoleErrors).toEqual([]);

    // Evidence for the docs/acceptance.md §2 budget — printed, not asserted.
    // eslint-disable-next-line no-console
    console.log(`[star-chain] run → layer visible: ${runMs} ms (budget 2000 ms, manual gate)`);
  });
});
