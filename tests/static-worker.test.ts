// The static Worker is the one-origin seam (ADR-0018): only `/api/*` reaches
// it, API requests are rate limited per client IP, and everything else falls
// through to Workers Static Assets. The rate limiter is stubbed here; the real
// binding is configured in `wrangler.assets.toml`.

import { describe, expect, it, vi } from "vite-plus/test";
import worker from "../server/static.ts";

const ORIGIN = "https://gis.example";

function env(overrides: Record<string, unknown> = {}) {
  return {
    ASSETS: { fetch: vi.fn(async () => new Response("asset", { status: 200 })) },
    BACKEND: { fetch: vi.fn(async () => Response.json({ version: 1 })) },
    API_RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    ...overrides,
  };
}

function request(path: string, init?: RequestInit): Request {
  return new Request(`${ORIGIN}${path}`, init);
}

describe("static Worker", () => {
  it("sends /api/* to the backend Worker", async () => {
    const e = env();
    const response = await worker.fetch(request("/api/health"), e);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 1 });
    expect(e.BACKEND.fetch).toHaveBeenCalledTimes(1);
    expect(e.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it("serves everything else from static assets", async () => {
    const e = env();
    const response = await worker.fetch(request("/"), e);

    expect(await response.text()).toBe("asset");
    expect(e.ASSETS.fetch).toHaveBeenCalledTimes(1);
    expect(e.BACKEND.fetch).not.toHaveBeenCalled();
  });

  it("limits API requests by client IP", async () => {
    const e = env();
    await worker.fetch(
      request("/api/fetch?url=https%3A%2F%2Fexample.test%2Fa.tif", {
        headers: { "CF-Connecting-IP": "203.0.113.7" },
      }),
      e,
    );

    expect(e.API_RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "203.0.113.7" });
  });

  it("returns 429 without calling the backend when the limiter denies", async () => {
    const e = env({
      API_RATE_LIMITER: { limit: vi.fn(async () => ({ success: false })) },
    });
    const response = await worker.fetch(request("/api/fetch"), e);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.json()).toEqual({ error: "rate limit exceeded" });
    expect(e.BACKEND.fetch).not.toHaveBeenCalled();
  });

  it("does not spend rate-limit units on health checks or preflights", async () => {
    const e = env();
    await worker.fetch(request("/api/health"), e);
    await worker.fetch(request("/api/fetch", { method: "OPTIONS" }), e);

    expect(e.API_RATE_LIMITER.limit).not.toHaveBeenCalled();
  });

  it("returns a JSON 502 if the service binding throws", async () => {
    const e = env({
      BACKEND: {
        fetch: vi.fn(async () => {
          throw new Error("binding unavailable");
        }),
      },
    });
    const response = await worker.fetch(request("/api/health"), e);

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "backend unavailable" });
  });
});
