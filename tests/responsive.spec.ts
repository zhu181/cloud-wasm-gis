// Issue #27 / docs/design/run-rail.md §2.4: the stylesheet's first breakpoint.
// Evidence, not assertion — each width is laid out by a real browser and the
// numbers (scrollWidth, bounding boxes, computed height) are read back.

import { expect, test, type Page } from "@playwright/test";

const WIDTHS = [
  { width: 375, height: 812, label: "phone" },
  { width: 768, height: 800, label: "tablet" },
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

for (const { width, height, label } of WIDTHS) {
  test(`${width}px (${label}): no horizontal scroll, rail and map both visible`, async ({
    page,
  }) => {
    await open(page, width, height);

    // This file compiles under the node tsconfig, which has no DOM lib: reach
    // the browser globals structurally, as tests/mcp.spec.ts does.
    const metrics = await page.evaluate(() => {
      const browser = globalThis as unknown as {
        innerWidth: number;
        document: { documentElement: { scrollWidth: number } };
      };
      return {
        scrollWidth: browser.document.documentElement.scrollWidth,
        innerWidth: browser.innerWidth,
      };
    });
    expect(metrics.scrollWidth, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(
      metrics.innerWidth,
    );

    // The rail is the run's output surface; the map is the product.
    const rail = page.getByTestId("console");
    await expect(rail).toBeVisible();
    await expect(page.getByTestId("map")).toBeVisible();

    for (const [name, selector] of [
      ["rail", '[data-testid="console"]'],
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
    } else {
      // Stacked layout scrolls like a document: the map is reachable, and once
      // scrolled to it is wholly on screen — not behind a bar or clipped.
      await page.getByTestId("map").scrollIntoViewIfNeeded();
      const map = await box(page, '[data-testid="map"]');
      expect(map.y, `map cannot be scrolled into view at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(map.y + map.height, `map is cut off at ${width}px`).toBeLessThanOrEqual(height + 1);
    }
  });
}

for (const { width, height, label } of WIDTHS.filter((entry) => entry.width <= BREAKPOINT)) {
  test(`${width}px (${label}): stacked editor → bar → rail → panels → map, at 16rem`, async ({
    page,
  }) => {
    await open(page, width, height);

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

    // The map row is 60vh: the map plus its toolbar fill it.
    const map = order[4];
    expect(map.height, `map is not the bottom 60vh at ${width}px`).toBeGreaterThan(height * 0.5);

    // The vertical splitter has nothing left to resize, but the element and its
    // accessible name stay (they are load-bearing on wide screens).
    const splitter = page.getByTestId("splitter-column");
    await expect(splitter).toHaveCount(1);
    await expect(splitter).toHaveAttribute("aria-label", "Resize the left column");
    await expect(splitter).toBeHidden();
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
      Copy: page.locator(".run-bar").getByRole("button", { name: "Copy", exact: true }),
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
  test(`${width}px (${label}): the two-column workspace and its splitter are unchanged`, async ({
    page,
  }) => {
    await open(page, width, height);

    const splitter = page.getByTestId("splitter-column");
    await expect(splitter).toBeVisible();
    await expect(splitter).toHaveAttribute("aria-label", "Resize the left column");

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
  });
}
