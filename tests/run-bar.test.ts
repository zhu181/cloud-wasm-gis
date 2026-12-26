// The Run bar's Cancel control (#71): a four-minute run needs a way out that
// is not closing the tab. The button is only live while a run is in flight,
// and it reports "cancelled", never "failed", once the worker says so.

import { describe, expect, test } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { RunBar } from "../src/shell/RunBar.tsx";

function documentFor(markup: string): Document {
  const window = new Window();
  window.document.body.innerHTML = markup;
  return window.document as unknown as Document;
}

function render(props: Partial<Parameters<typeof RunBar>[0]> = {}): Document {
  return documentFor(
    renderToStaticMarkup(
      createElement(RunBar, {
        running: false,
        elapsedMs: null,
        last: null,
        runError: null,
        sceneCount: 0,
        layerCount: 0,
        logCount: 0,
        onRun: () => {},
        onCancel: () => {},
        onSample: () => {},
        onClear: () => {},
        onCopy: () => {},
        ...props,
      }),
    ),
  );
}

describe("cancel button", () => {
  test("is disabled while idle", () => {
    const cancel = render().querySelector('[data-testid="cancel-button"]') as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
  });

  test("is enabled while a run is in flight, next to the disabled Run button", () => {
    const document = render({ running: true, elapsedMs: 1200 });
    expect(
      (document.querySelector('[data-testid="cancel-button"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (document.querySelector('[data-testid="run-button"]') as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("a cancelled run reads as cancelled, not as a failure", () => {
    const document = render({ last: { status: "cancelled", ms: 2400 } });
    const status = document.querySelector(".run-status")?.textContent ?? "";
    expect(status).toContain("Cancelled after 2.4 s");
    expect(document.querySelector('[data-testid="run-error"]')).toBeNull();
  });
});
