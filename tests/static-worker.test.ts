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

describe("security headers (#72)", () => {
  it("puts the policy on the document, the assets and the API alike", async () => {
    const e = env();
    const doc = await worker.fetch(request("/"), e);
    const asset = await worker.fetch(request("/assets/index.js"), e);
    const api = await worker.fetch(request("/api/health"), e);

    for (const response of [doc, asset, api]) {
      const csp = response.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(response.headers.get("Strict-Transport-Security")).toContain("max-age=");
    }
  });

  it("keeps 'unsafe-eval' off the main thread, and allows wasm it does compile", async () => {
    const response = await worker.fetch(request("/"), env());
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    // Verified in Chromium: without 'wasm-unsafe-eval' the COG decoder's
    // WebAssembly.compile is blocked on the main thread.
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-eval'");
    // Inline styles are MapLibre's runtime styles, which cannot be hashed.
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  it("relaxes the policy for the sandbox worker only (ADR-0006)", async () => {
    // Verified in Chromium: a module worker inherits the document policy, so
    // the worker's own header is what lets `new Function` run — and only there.
    const sandbox = await worker.fetch(request("/assets/script-worker-DZJ8olI-.js"), env());
    expect(sandbox.headers.get("Content-Security-Policy")).toContain("'unsafe-eval'");

    for (const path of ["/assets/index-CpQ0geau.js", "/assets/editor.worker-uluNhpFQ.js"]) {
      const other = await worker.fetch(request(path), env());
      expect(other.headers.get("Content-Security-Policy")).not.toContain("'unsafe-eval'");
    }
  });

  it("allows exactly the data origins the page fetches from", async () => {
    const response = await worker.fetch(request("/"), env());
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("https://earth-search.aws.element84.com");
    expect(csp).toContain("https://planetarycomputer.microsoft.com");
    expect(csp).toContain("https://openeo.dataspace.copernicus.eu");
    expect(csp).toContain("worker-src 'self' blob:");
    expect(csp).toContain("img-src 'self' blob: data:");
    // Scene thumbnails come straight from the data origins (LayerPanel <img>).
    expect(csp).toMatch(/img-src [^;]*https:\/\/sentinel-cogs\.s3\.us-west-2\.amazonaws\.com/);
  });

  it("lets MapLibre's image source fetch ctx.map PNG layers from blob: URLs", async () => {
    // Regression: ctx.map.addLayer renders a PNG blob: and MapLibre's image
    // source fetches it through XHR, which connect-src governs. With blob:
    // missing from connect-src the layer was listed visible and drew nothing
    // under the production CSP (dev had no CSP, so it looked fine there).
    const response = await worker.fetch(request("/"), env());
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    const connectSrc = csp.split(";").find((part) => part.trim().startsWith("connect-src ")) ?? "";
    expect(connectSrc.split(/\s+/)).toContain("blob:");
  });

  it("adds a cross-origin dev backend to connect-src when configured", async () => {
    const same = await worker.fetch(request("/"), env());
    expect(same.headers.get("Content-Security-Policy")).not.toContain("http://localhost:8787");

    const dev = await worker.fetch(request("/"), env({ BACKEND_URL: "http://localhost:8787" }));
    expect(dev.headers.get("Content-Security-Policy")).toContain("http://localhost:8787");
  });

  it("keeps the upstream Content-Type — bytes stay bytes", async () => {
    const e = env({
      ASSETS: {
        fetch: vi.fn(
          async () => new Response("binary", { headers: { "Content-Type": "image/png" } }),
        ),
      },
    });
    const response = await worker.fetch(request("/tile.png"), e);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Content-Security-Policy")).toBeTruthy();
  });

  it("does not break cross-origin isolation the page needs, nor add COEP it cannot use", async () => {
    const response = await worker.fetch(request("/"), env());
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    // require-corp would block the CORS-less S3 tiles MapLibre loads.
    expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBeNull();
  });
});
