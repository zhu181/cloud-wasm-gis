// Static site Worker (ADR-0018).
//
// Workers Static Assets serves `dist/` directly. Only `/api/*` is routed
// through this script first, so the page and its optional backend share one
// public origin while the backend remains a separate Worker.
//
// The API path is also the service's cheapest abuse control point: every
// request except a health probe or a CORS preflight consumes one unit from a
// per-IP, per-location rate limit. The limits are intentionally approximate
// (Cloudflare's Rate Limiting API is local to each edge location); a strict
// global counter would need a Durable Object and is not worth the latency for
// this prototype.

import { withSecurityHeaders } from "./security.ts";

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  ASSETS: Fetcher;
  BACKEND: Fetcher;
  /** Absent under `vp dev` and in unit tests; production has the binding. */
  API_RATE_LIMITER?: RateLimiter;
  /** Cross-origin dev backend (BACKEND_URL); empty/absent in production, where
   *  the backend is reached over the service binding at the same origin. */
  BACKEND_URL?: string;
}

const RATE_LIMIT_EXEMPT = new Set(["/api/health"]);

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function rateLimitKey(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function checkRateLimit(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    !url.pathname.startsWith("/api/") ||
    request.method === "OPTIONS" ||
    RATE_LIMIT_EXEMPT.has(url.pathname)
  ) {
    return null;
  }

  const limiter = env.API_RATE_LIMITER;
  if (!limiter) return null;

  try {
    const { success } = await limiter.limit({ key: rateLimitKey(request) });
    if (success) return null;
  } catch (error) {
    // Fail open, like Cloudflare's own rate limiting rules: a limiter outage
    // must not take the API down with it.
    console.warn(`[static-worker] rate limiter failed: ${String(error)}`);
    return null;
  }

  return json({ error: "rate limit exceeded" }, 429, { "Retry-After": "60" });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // #72: every response leaves this Worker with the same header set. The CSP
    // has to cover the document and the API alike, because the page and its
    // API share one origin (ADR-0018).
    const options = {
      backendOrigin: env.BACKEND_URL ?? null,
      pathname: new URL(request.url).pathname,
    };

    const limited = await checkRateLimit(request, env);
    if (limited) return withSecurityHeaders(limited, options);

    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return withSecurityHeaders(await env.BACKEND.fetch(request), options);
      } catch (error) {
        console.error(`[static-worker] backend fetch failed: ${String(error)}`);
        return withSecurityHeaders(json({ error: "backend unavailable" }, 502), options);
      }
    }

    return withSecurityHeaders(await env.ASSETS.fetch(request), options);
  },
};
