import { expect, type Page } from "@playwright/test";

/**
 * Replaces the editor's script with `code`.
 *
 * Monaco here runs on the EditContext API: its only input surface is a
 * non-visible `<div class="native-edit-context" role="textbox">`, so a
 * `click()` waits forever and a click on the editor box need not move focus —
 * the keystrokes then go to the page and the run silently uses the sample
 * script. So: focus that div, replace, and read the rendered lines back.
 */
export async function setScript(page: Page, code: string): Promise<void> {
  const editor = page.getByTestId("script-editor");
  await editor.getByRole("textbox", { name: "Editor content" }).focus();
  await page.keyboard.press("ControlOrMeta+a");
  // One insertText of a long, multi-line string loses content and newlines
  // under EditContext; 120-character appends at the cursor stick.
  const chunks = code.match(/[\s\S]{1,120}/g) ?? [];
  for (const chunk of chunks) await page.keyboard.insertText(chunk);

  // Only the rendered (viewport) lines are in the DOM.
  const visible = editor.locator(".view-lines");
  const flat = (text: string) => text.replace(/\s+/g, " ");
  await expect(visible).toContainText(flat(code).slice(0, 24), { timeout: 10_000 });
  await expect(visible).toContainText(flat(code).slice(-24), { timeout: 10_000 });
}
