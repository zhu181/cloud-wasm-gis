import { describe, expect, it } from "vite-plus/test";
import { isTokenExpired, jwtExp, normalizePastedToken } from "../src/token.ts";

// helpers from #15: paste intake accepts "Bearer " prefixes and rejects an
// already-expired JWT up front (docs/openeo-device-login.md step 4).

// Precomputed JWT fixtures (payload is base64url of the JSON shown); the test
// environment's Buffer/btoa polyfills are unreliable, so these are literals.
const past = "sig.eyJleHAiOjEwMDB9.sig"; // exp: 1000
const future = "sig.eyJleHAiOjQwMDAwMDAwMDB9.sig"; // exp: 4000000000

describe("normalizePastedToken", () => {
  it("passes a raw token through", () => {
    expect(normalizePastedToken("  abc  ")).toBe("abc");
  });

  it("strips a Bearer prefix case-insensitively", () => {
    expect(normalizePastedToken("Bearer abc")).toBe("abc");
    expect(normalizePastedToken("bearer   abc")).toBe("abc");
    expect(normalizePastedToken("BEARER\tabc")).toBe("abc");
  });

  it("does not mangle a token that merely contains the word", () => {
    expect(normalizePastedToken("xbearerx")).toBe("xbearerx");
  });
});

describe("jwtExp", () => {
  it("reads exp from a real-shaped JWT", () => {
    expect(jwtExp("sig.eyJleHAiOjE3MDAwMDAwMDAsInN1YiI6Im1lIn0.sig")).toBe(1700000000);
  });

  it("returns null for non-JWT input and missing/odd exp", () => {
    expect(jwtExp("not-a-jwt")).toBeNull();
    expect(jwtExp("sig.e30.sig")).toBeNull(); // payload {}
    expect(jwtExp("sig.eyJleHAiOiJzb29uIn0.sig")).toBeNull(); // exp: "soon"
  });
});

describe("isTokenExpired", () => {
  it("is true only for a JWT exp in the past", () => {
    expect(isTokenExpired(past, 2000)).toBe(true);
    expect(isTokenExpired(future, 2000)).toBe(false);
    expect(isTokenExpired(past)).toBe(true);
  });

  it("treats exp == now as expired", () => {
    expect(isTokenExpired(past, 1000)).toBe(true);
  });

  it("never expires an unparsable token (CDSE will police it on use)", () => {
    expect(isTokenExpired("not-a-jwt")).toBe(false);
  });
});
