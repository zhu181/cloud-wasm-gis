// The login panel's token guard (docs/acceptance.md §4 item 2, ADR-0010):
// an already-expired JWT is refused before anything is spent on it, and the
// happy path only stores the token in memory — no request leaves the page.

import { expect, test } from "@playwright/test";

const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

const tokenWithExp = (secondsFromNow: number): string => {
  const exp = Math.floor(Date.now() / 1000) + secondsFromNow;
  return `${b64url({ alg: "RS256" })}.${b64url({ exp, sub: "test" })}.sig`;
};

test("an expired pasted token is refused, and a live one is kept in memory only", async ({
  page,
}) => {
  const outbound: string[] = [];
  page.on("request", (request) => {
    outbound.push(request.url());
  });

  await page.goto("/");
  await page.getByText("Paste a token instead").click();
  const input = page.getByLabel("Access token");

  // Expired: the panel refuses from the `exp` claim alone.
  await input.fill(tokenWithExp(-600));
  await page.getByRole("button", { name: "Use token" }).click();
  await expect(page.getByTestId("login-error")).toContainText("already expired");
  await expect(page.getByTestId("connected-note")).toHaveCount(0);

  // Live: accepted, and nothing is fetched — the token is only held in memory.
  const before = outbound.length;
  await input.fill(`Bearer ${tokenWithExp(3600)}`);
  await page.getByRole("button", { name: "Use token" }).click();
  await expect(page.getByTestId("connected-note")).toBeVisible();
  expect(outbound.length).toBe(before);

  // It is not persisted anywhere a reload could read.
  const storage = await page.evaluate(() => ({
    local: JSON.stringify(localStorage),
    session: JSON.stringify(sessionStorage),
  }));
  expect(storage.local).not.toContain("eyJ");
  expect(storage.session).not.toContain("eyJ");
});
