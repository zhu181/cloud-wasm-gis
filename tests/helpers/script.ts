import { type Page } from "@playwright/test";

/** Clipboard marker that cannot be mistaken for a script. */
const COPY_FAILED = "__setScript-copy-failed__";

// Playwright types `navigator` inside `evaluate` as WorkerNavigator, which has
// no clipboard; the callback runs in the page, where it does.
type ClipboardNavigator = {
  clipboard: { readText(): Promise<string>; writeText(text: string): Promise<void> };
};

function writeClipboard(page: Page, text: string): Promise<void> {
  return page.evaluate(async (value) => {
    await (navigator as unknown as ClipboardNavigator).clipboard.writeText(value);
  }, text);
}

function readClipboard(page: Page): Promise<string> {
  return page.evaluate(async () => {
    return (navigator as unknown as ClipboardNavigator).clipboard.readText();
  });
}

/**
 * Replaces the editor's script with `code`.
 *
 * Monaco here runs on the EditContext API: its only input surface is a
 * non-visible `<div class="native-edit-context" role="textbox">`, so a
 * `click()` waits forever and a click on the editor box need not move focus —
 * the keystrokes then go to the page and the run silently uses the sample
 * script. Focus that div, then paste the whole script in one edit: chunked
 * `insertText` loses or merges chunks under load, which left the worker running
 * a syntax error and the test waiting for a layer that never arrived.
 *
 * Even a paste can land before select-all/focus settles, so read the model back
 * (select-all + copy, not the viewport) and retry until it matches. Fail here,
 * at the actual corruption, rather than 240 s later in a run that never starts.
 */
export async function setScript(page: Page, code: string): Promise<void> {
  const editor = page.getByTestId("script-editor");
  const box = editor.getByRole("textbox", { name: "Editor content" });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const normalize = (text: string) => text.replace(/\r\n/g, "\n");
  const want = normalize(code);
  let got = "";
  let failure: unknown;

  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await writeClipboard(page, code);
      await box.focus();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("ControlOrMeta+v");

      // A sentinel first, so a copy that never happened cannot pass by leaving
      // the script we wrote on the clipboard.
      await writeClipboard(page, COPY_FAILED);
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("ControlOrMeta+c");
      got = normalize(await readClipboard(page));
      if (got === want) return;
    } catch (error) {
      failure = error;
    }
  }

  const detail = failure instanceof Error ? ` (${failure.message})` : "";
  throw new Error(
    `setScript: editor did not take the script after 4 attempts${detail}\n` +
      `want: ${JSON.stringify(want)}\ngot:  ${JSON.stringify(got)}`,
  );
}
