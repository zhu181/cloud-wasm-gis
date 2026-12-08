// Token intake helpers for the login bridge (#15 / docs/openeo-device-login.md).
// Pure functions — no network, no storage.

/** Accepts a raw access token or a `Bearer <token>` prefix; returns the raw token. */
export function normalizePastedToken(input: string): string {
  const trimmed = input.trim();
  return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "") : trimmed;
}

/**
 * Extracts the `exp` claim (seconds since epoch) from a JWT, or null when the
 * input is not a three-part JWT we can parse. We decode, never verify — CDSE
 * verifies the signature when the token is used; here it is only a UX check.
 */
export function jwtExp(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    // b64url → standard base64 with restored padding.
    const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

/** True when the token carries an exp claim that is already in the past. */
export function isTokenExpired(token: string, nowSeconds = Date.now() / 1000): boolean {
  const exp = jwtExp(token);
  return exp !== null && exp <= nowSeconds;
}
