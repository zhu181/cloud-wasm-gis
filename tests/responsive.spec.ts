// Issue #27 / docs/design/run-rail.md §2.4: the stylesheet's first breakpoint.
// Evidence, not assertion — each width is laid out by a real browser and the
// numbers (scrollWidth, bounding boxes, computed height) are read back.
//
// Reachability is not layout: nothing here scrolls the page into position
// before measuring. The map may sit below the fold on a phone, but the order,
// the bounds and the absence of overlap are asserted where the document puts it.

import { expect, test, type Page } from "@playwright/test";

const WIDTHS = [
  { width: 375, height: 812, label: "phone" },
  { width: 768, height: 800, label: "tablet" },
  { width: 1024, height: 600, label: "short laptop" },
  { width: 1024, height: 800, label: "laptop" },
  { width: 1440, height: 900, label: "desktop" },
] as const;

/** The breakpoint from §2.4: at or below this the workspace is one column. */
const BREAKPOINT = 900;

async function open(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto("/");
  await expect(page.getByTestId("map")).toBeVisible();
}

/** Top/left/width/height of a selector, or -1 for a missing element. */
async function box(page: Page, selector: string) {
  const found = await page.locator(selector).first().boundingBox();
  return found ?? { x: -1, y: -1, width: 0, height: 0 };
}

/** Viewport and document metrics, reached structurally (no DOM lib here). */
async function metrics(page: Page) {
  return page.evaluate(() => {
    const browser = globalThis as unknown as {
      innerWidth: number;
      innerHeight: number;
      document: { documentElement: { scrollWidth: number; scrollHeight: number } };
    };
    return {
      scrollWidth: browser.document.documentElement.scrollWidth,
      scrollHeight: browser.document.documentElement.scrollHeight,
      innerWidth: browser.innerWidth,
      innerHeight: browser.innerHeight,
    };
  });
}

for (const { width, height, label } of WIDTHS) {
  test(`${width}px (${label}): no horizontal scroll, rail, status and map visible`, async ({
    page,
  }) => {
    await open(page, width, height);

    const page_ = await metrics(page);
    expect(page_.scrollWidth, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(
      page_.innerWidth,
    );

    // The rail is the run's output surface and the status is its sentence.
    await expect(page.getByTestId("console")).toBeVisible();
    await expect(page.locator(".run-status")).toBeVisible();
    await expect(page.getByTestId("map")).toBeVisible();

    for (const [name, selector] of [
      ["rail", '[data-testid="console"]'],
      ["status", ".run-status"],
      ["map", '[data-testid="map"]'],
    ] as const) {
      const found = await box(page, selector);
      expect(found.width, `${name} has no width at ${width}px`).toBeGreaterThan(0);
      expect(found.height, `${name} has no height at ${width}px`).toBeGreaterThan(0);
      expect(found.y, `${name} starts above the viewport at ${width}px`).toBeGreaterThanOrEqual(0);
    }

    // A wide screen is still a fixed-height workspace: nothing may hang below it.
    if (width > BREAKPOINT) {
      const map = await box(page, '[data-testid="map"]');
      expect(map.y + map.height, `map sits below the viewport at ${width}px`).toBeLessThanOrEqual(
        height + 1,
      );

      // The map fitting is not the same thing as the page fitting: absolutely
      // positioned `.sr-only` labels resolve against the initial containing
      // block, so their static position inside the scrolled panel column used
      // to stretch the document to ~2.4k px while the map still fit. Only the
      // panel area scrolls on a wide screen.
      expect(
        page_.scrollHeight,
        `the document scrolls as a whole at ${width}px`,
      ).toBeLessThanOrEqual(page_.innerHeight + 1);

      // A fixed 22rem editor is 352px at any window height, so on a short
      // laptop it takes the whole left column and the panel area collapses to
      // 0px — the panels are still in the DOM, just unreachable. The default
      // height is capped at 45% of the viewport for exactly this case.
      const editor = await box(page, "[data-testid='script-editor']");
      expect(
        editor.height,
        `the editor exceeds 45% of the height at ${width}px`,
      ).toBeLessThanOrEqual(height * 0.45 + 1);
      const panels = await page.locator(".left-scroll").evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        scroll: element.scrollHeight,
      }));
      expect(panels.height, `the panel area collapsed at ${width}px`).toBeGreaterThan(0);
      expect(panels.scroll, `the panels do not scroll at ${width}px`).toBeGreaterThan(
        panels.height,
      );
    }
  });
}

for (const { width, height, label } of WIDTHS.filter((entry) => entry.width <= BREAKPOINT)) {
  test(`${width}px (${label}): stacked editor → bar → rail → bounded panels → 60vh map`, async ({
    page,
  }) => {
    await open(page, width, height);
    const page_ = await metrics(page);

    const order = await Promise.all(
      [
        "[data-testid='script-editor']",
        ".run-bar",
        '[data-testid="console"]',
        ".left-scroll",
        '[data-testid="map"]',
      ].map((selector) => box(page, selector)),
    );
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i].y,
        `element ${i} is not below element ${i - 1} at ${width}px`,
      ).toBeGreaterThan(order[i - 1].y);
      // Stacked, not overlapping: the next block starts at or below the last
      // block's bottom edge, so nothing is painted under something else.
      expect(
        order[i].y,
        `element ${i} overlaps element ${i - 1} at ${width}px`,
      ).toBeGreaterThanOrEqual(order[i - 1].y + order[i - 1].height - 1);
    }

    // The editor's height is the breakpoint's, not the desktop default (22rem).
    const editorHeight = await page
      .locator("[data-testid='script-editor']")
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(editorHeight).toBe(16 * 16);

    // The rail's first line is on a phone screen without scrolling.
    const rail = order[2];
    expect(rail.y + rail.height, `rail is below the fold at ${width}px`).toBeLessThanOrEqual(
      page_.innerHeight + 1,
    );

    // Nine panels are bounded, not left to grow: the panel area stops at 40vh
    // and scrolls instead of pushing the map several viewports down.
    const panels = await page.locator(".left-scroll").evaluate((element) => {
      const browser = globalThis as unknown as {
        getComputedStyle(el: unknown): { maxHeight: string; overflowY: string };
      };
      const style = browser.getComputedStyle(element);
      return {
        height: element.getBoundingClientRect().height,
        maxHeight: style.maxHeight,
        overflowY: style.overflowY,
      };
    });
    expect(
      Number.parseFloat(panels.maxHeight),
      `panel area is unbounded at ${width}px`,
    ).toBeCloseTo(height * 0.4, 0);
    expect(panels.height, `panel area exceeds 40vh at ${width}px`).toBeLessThanOrEqual(
      height * 0.4 + 1,
    );
    expect(panels.overflowY, `panel area does not scroll at ${width}px`).toBe("auto");

    // The map is a real 60vh row: its height is the row's (minus the toolbar),
    // it starts below the bounded panel area, and it fits inside that row — so
    // it is neither clipped nor overlapped. Document scrolling is fine.
    const map = order[4];
    const right = await page.locator(".right").evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    // The grid row is exactly 60vh; the map fills it below the toolbar.
    const rowHeight = right.bottom - right.top;
    expect(rowHeight, `map row is not 60vh at ${width}px`).toBeCloseTo(height * 0.6, 0);
    // The toolbar is one line that scrolls sideways rather than wrapping, so the
    // map keeps most of the row: four fifths of it, not "the row minus the
    // toolbar's height", which changes with every control added to it.
    expect(map.height, `map does not fill its 60vh row at ${width}px`).toBeGreaterThanOrEqual(
      rowHeight * 0.8,
    );
    expect(map.height, `map is taller than its row at ${width}px`).toBeLessThanOrEqual(
      rowHeight + 1,
    );
    expect(map.y, `map starts above the panel area at ${width}px`).toBeGreaterThanOrEqual(
      order[3].y + order[3].height - 1,
    );
    expect(map.y + map.height, `map is clipped by its row at ${width}px`).toBeLessThanOrEqual(
      right.bottom + 1,
    );
    expect(map.y + map.height, `map is clipped by the document at ${width}px`).toBeLessThanOrEqual(
      page_.scrollHeight + 1,
    );

    // The vertical splitter has nothing left to resize, but the element and its
    // accessible name stay (they are load-bearing on wide screens). The
    // horizontal one would only change the forced 16rem editor, so it must not
    // be a dead focus stop either.
    const splitter = page.getByTestId("splitter-column");
    await expect(splitter).toHaveCount(1);
    await expect(splitter).toHaveAttribute("aria-label", "Resize the left column");
    await expect(splitter).toBeHidden();
    await expect(page.getByTestId("splitter-editor")).toBeHidden();
  });
}

for (const { width, height, label } of WIDTHS.filter((entry) => entry.width <= BREAKPOINT)) {
  test(`${width}px (${label}): the map toolbar fits its row without a sideways swipe`, async ({
    page,
  }) => {
    await open(page, width, height);

    // The readout is the widest thing the row holds and it only exists once a
    // box is drawn, so the fit is measured with a real AOI in place. Drawing is
    // a gesture on the canvas, so the map is brought into view for the drag;
    // the toolbar is measured afterwards, where the document puts it.
    await page.getByTestId("map").scrollIntoViewIfNeeded();
    await page.getByTestId("draw-bbox").click();
    const map = await box(page, '[data-testid="map"]');
    await page.mouse.move(map.x + map.width / 2 - 40, map.y + map.height / 2 - 25);
    await page.mouse.down();
    await page.mouse.move(map.x + map.width / 2 + 40, map.y + map.height / 2 + 25, { steps: 8 });
    await page.mouse.up();

    const readout = page.locator(".map-toolbar code");
    await expect(readout).toBeVisible();
    // Every digit of the box survives the compaction: it is stated nowhere else.
    await expect(readout).toHaveText(/^-?\d+\.\d{3}, -?\d+\.\d{3}, -?\d+\.\d{3}, -?\d+\.\d{3}$/);

    const toolbar = await page.locator(".map-toolbar").evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }));
    expect(toolbar.scroll, `the toolbar needs a sideways swipe at ${width}px`).toBe(toolbar.client);

    // The compaction shrinks the labels and lets the readout take a line of its
    // own; it must not undo the row's overflow fallback, the column's
    // permission to shrink, or the page's own width.
    const fallback = await page.locator(".map-toolbar").evaluate((element) => {
      const style = getComputedStyle(element);
      return { wrap: style.flexWrap, overflow: style.overflowX };
    });
    expect(fallback).toEqual({ wrap: "wrap", overflow: "auto" });

    // The numbers stay on one unbroken line: they are the only statement of the
    // box, so a value split across two lines is unreadable.
    const readoutBox = await readout.boundingBox();
    expect(readoutBox?.height ?? 0).toBeLessThan(24);
    const minWidth = await page
      .locator(".right")
      .evaluate((element) => getComputedStyle(element).minWidth);
    expect(minWidth, `the right column cannot shrink at ${width}px`).toBe("0px");
    const page_ = await metrics(page);
    expect(page_.scrollWidth, `the page scrolls sideways at ${width}px`).toBeLessThanOrEqual(
      page_.innerWidth,
    );

    // The short label is what the row shows; the full phrase stays the
    // control's accessible name, so the long form is still reachable.
    await expect(page.locator(".map-toolbar .aoi-short").first()).toHaveText("Draw");
    for (const phrase of ["Draw AOI", "Show AOI", "Clear AOI"]) {
      await expect(page.getByLabel(phrase, { exact: true })).toHaveCount(1);
    }
  });
}

for (const { width, height, label } of WIDTHS.filter((entry) => entry.width <= BREAKPOINT)) {
  test(`${width}px (${label}): Run, Clear, Copy are 44×44 with the 8px rhythm`, async ({
    page,
  }) => {
    await open(page, width, height);

    const buttons = {
      Run: page.getByTestId("run-button"),
      Clear: page.getByTestId("clear-logs"),
      Copy: page.getByTestId("copy-logs"),
    };
    for (const [name, button] of Object.entries(buttons)) {
      const found = await button.boundingBox();
      expect(found, `${name} is not rendered at ${width}px`).not.toBeNull();
      expect(found?.width, `${name} is narrower than 44px at ${width}px`).toBeGreaterThanOrEqual(
        44,
      );
      expect(found?.height, `${name} is shorter than 44px at ${width}px`).toBeGreaterThanOrEqual(
        44,
      );
    }

    const gaps = await page.evaluate(() => {
      const browser = globalThis as unknown as {
        document: { querySelector(selector: string): unknown; body: unknown };
        getComputedStyle(element: unknown): { gap: string };
      };
      return [".run-bar", ".run-bar-tools"].map(
        (selector) =>
          browser.getComputedStyle(
            browser.document.querySelector(selector) ?? browser.document.body,
          ).gap,
      );
    });
    expect(gaps).toEqual(["8px", "8px"]);
  });
}

for (const { width, height, label } of WIDTHS.filter((entry) => entry.width > BREAKPOINT)) {
  test(`${width}px (${label}): the two-column workspace and its splitters are unchanged`, async ({
    page,
  }) => {
    await open(page, width, height);

    const splitter = page.getByTestId("splitter-column");
    await expect(splitter).toBeVisible();
    await expect(splitter).toHaveAttribute("aria-label", "Resize the left column");

    // Both handles still work above the breakpoint: the editor one changes a
    // height the layout reads, so it must stay visible and focused-able.
    const editorSplitter = page.getByTestId("splitter-editor");
    await expect(editorSplitter).toBeVisible();
    await expect(editorSplitter).toHaveAttribute("aria-label", "Resize the script editor");

    const left = await box(page, ".left");
    const map = await box(page, '[data-testid="map"]');
    expect(map.x, `the map is not beside the left column at ${width}px`).toBeGreaterThanOrEqual(
      left.x + left.width,
    );

    // A wide screen keeps the resizable editor rather than the 16rem breakpoint one.
    const editorHeight = await page
      .locator("[data-testid='script-editor']")
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(editorHeight).toBeGreaterThan(16 * 16);

    // Dragging the editor splitter to its maximum must not hand the whole
    // column to the editor: on a short window the old 70vh ceiling exceeded the
    // column's height minus the bar and rail, the panel area collapsed to 0px
    // and the document grew again. The ceiling is measured from the column, so
    // the panels keep a scroll region and the page keeps fitting.
    const splitterBox = await editorSplitter.boundingBox();
    expect(splitterBox).not.toBeNull();
    const cx = (splitterBox?.x ?? 0) + (splitterBox?.width ?? 0) / 2;
    const cy = (splitterBox?.y ?? 0) + (splitterBox?.height ?? 0) / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx, cy + height, { steps: 8 }); // drag the editor as tall as possible
    await page.mouse.up();

    const after = await page.locator(".left-scroll").evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      scroll: element.scrollHeight,
    }));
    expect(after.height, `the drag collapsed the panels at ${width}px`).toBeGreaterThan(0);
    expect(after.scroll, `the panels do not scroll after the drag at ${width}px`).toBeGreaterThan(
      after.height,
    );
    const page_ = await metrics(page);
    expect(
      page_.scrollHeight,
      `the drag re-created the page scroll at ${width}px`,
    ).toBeLessThanOrEqual(page_.innerHeight + 1);
  });
}
