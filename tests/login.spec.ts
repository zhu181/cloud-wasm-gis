// The login panel's token guard (docs/acceptance.md §4 item 2, ADR-0010):
// an already-expired JWT is refused before anything is spent on it, and the
// happy path only stores the token in memory — no request carries it.
//
// The invariant is about the credential, not about the page going quiet. The map
// keeps fetching basemap tiles, the catalogue keeps probing and the sample
// collection keeps loading while this spec runs, so counting every request made
// the assertion load-dependent (#26). Only evidence of *use* counts: the pasted
// token appearing in a request's URL, headers or body, or a request to the
// openEO backend — the token's only network consumer in the app.

import { expect, test } from "@playwright/test";

const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A JWT whose `exp` is the given offset from now. The random signature makes
 *  this token's presence in a request unambiguous. */
const tokenWithExp = (secondsFromNow: number): string => {
  const exp = Math.floor(Date.now() / 1000) + secondsFromNow;
  const signature = crypto.randomUUID().replaceAll("-", "");
  return `${b64url({ alg: "RS256" })}.${b64url({ exp, sub: "test" })}.${signature}`;
};

/** The backend `ctx.openeo` talks to — a request here is the token in flight. */
const OPENEO_BACKEND = /openeo\.dataspace\.copernicus\.eu/;

/** `postData()` buffers the body and throws on a request that has none. */
const postData = (read: () => string | null): string => {
  try {
    return read() ?? "";
  } catch {
    return "";
  }
};

interface Seen {
  url: string;
  headers: string; // JSON, so a token in any header is a substring match
  body: string;
}

test("an expired pasted token is refused, and a live one is kept in memory only", async ({
  page,
}) => {
  const outbound: Seen[] = [];
  page.on("request", (request) => {
    outbound.push({
      url: request.url(),
      headers: JSON.stringify(request.headers()),
      body: postData(request.postData.bind(request)),
    });
  });

  await page.goto("/");
  await page.getByText("Paste a token instead").click();
  const input = page.getByLabel("Access token");

  // Expired: the panel refuses from the `exp` claim alone.
  await input.fill(tokenWithExp(-600));
  await page.getByRole("button", { name: "Use token" }).click();
  await expect(page.getByTestId("login-error")).toContainText("already expired");
  await expect(page.getByTestId("connected-note")).toHaveCount(0);

  // Live: accepted, and nothing uses it — the token is only held in memory.
  const before = outbound.length;
  const live = tokenWithExp(3600);
  await input.fill(`Bearer ${live}`);
  await page.getByRole("button", { name: "Use token" }).click();
  await expect(page.getByTestId("connected-note")).toBeVisible();

  // ADR-0010: the token is not sent anywhere. Background traffic is fine; a
  // request carrying the token, or reaching the openEO backend, is not.
  const afterClick = outbound.slice(before);
  const carrying = afterClick.filter(
    (request) =>
      request.url.includes(live) || request.headers.includes(live) || request.body.includes(live),
  );
  expect(
    carrying.map((request) => request.url),
    "the pasted token was sent",
  ).toEqual([]);
  expect(
    afterClick.filter((request) => OPENEO_BACKEND.test(request.url)).map((request) => request.url),
    "a request reached the openEO backend after Use token",
  ).toEqual([]);

  // It is not persisted anywhere a reload could read.
  const storage = await page.evaluate(() => ({
    local: JSON.stringify(localStorage),
    session: JSON.stringify(sessionStorage),
  }));
  expect(storage.local).not.toContain("eyJ");
  expect(storage.session).not.toContain("eyJ");
});
