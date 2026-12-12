import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { discoverBackend, resetWarnOnceForTests } from "../src/backend-config.ts";

// Discovery must degrade silently to "no backend" on any failure (ADR-0011 Q14),
// including an unreachable or wrong-version /api/health (docs/thin-backend.md §3).

type Route = (url: string) => Response | Promise<Response> | undefined;

/** Stubs fetch with a URL router, so config.json and /api/health answer apart. */
function routeFetch(...routes: Route[]): ReturnType<typeof vi.fn> {
  const fake = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const route of routes) {
      const response = await route(url);
      if (response) return response;
    }
    return new Response("", { status: 404 });
  });
  vi.stubGlobal("fetch", fake);
  return fake;
}

const config =
  (backendUrl: string): Route =>
  (url) =>
    url.endsWith("config.json") ? Response.json({ backendUrl }) : undefined;

const health =
  (payload: unknown, status = 200): Route =>
  (url) =>
    url.endsWith("/api/health") ? Response.json(payload, { status }) : undefined;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  resetWarnOnceForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("discoverBackend", () => {
  it("returns null on 404 (the normal no-backend case)", async () => {
    routeFetch();
    expect(await discoverBackend("/")).toBeNull();
  });

  it("returns null on malformed JSON or a malformed payload", async () => {
    routeFetch(() => new Response("{oops", { status: 200 }));
    expect(await discoverBackend("/")).toBeNull();

    resetWarnOnceForTests();
    routeFetch(() => Response.json({ wrong: "shape" }));
    expect(await discoverBackend("/")).toBeNull();
  });

  it("returns null when the network itself fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network down")));
    expect(await discoverBackend("/")).toBeNull();
  });

  it("parses and normalises a valid config only after a healthy probe", async () => {
    const probe = routeFetch(config("http://localhost:5173/"), health({ version: 1 }));
    expect(await discoverBackend("/")).toEqual({
      backendUrl: "http://localhost:5173",
    });
    expect(String(probe.mock.calls[1]![0])).toBe("http://localhost:5173/api/health");
  });

  it("accepts an empty backendUrl as the same-origin backend", async () => {
    const probe = routeFetch(config(""), health({ version: 1 }));
    expect(await discoverBackend("/")).toEqual({ backendUrl: "" });
    expect(String(probe.mock.calls[1]![0])).toBe("/api/health");
  });

  it("returns null when the backend is configured but unhealthy", async () => {
    routeFetch(config("https://api.example.dev"), health({ version: 1 }, 500));
    expect(await discoverBackend("/")).toBeNull();

    resetWarnOnceForTests();
    routeFetch(config("https://api.example.dev"), health({ version: 2 }));
    expect(await discoverBackend("/")).toBeNull();

    resetWarnOnceForTests();
    routeFetch(config("https://api.example.dev")); // health 404s
    expect(await discoverBackend("/")).toBeNull();
  });

  it("warns at most once", async () => {
    routeFetch();
    await discoverBackend("/");
    await discoverBackend("/");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
