// Thin backend handler — ADR-0011 / issue #16.
//
// Workers-shaped on purpose: a single `fetch(Request)` entry point using only Web
// APIs (fetch, Request, Response, crypto.subtle, URL), no Node imports, so the
// file drops into a Cloudflare Worker when hosting day arrives. Two endpoints
// behind /api/*: an authorless byte proxy for CORS-blocked CDSE result assets
// (#14 proxy arm) and a stateless device-flow broker that removes the terminal
// command and the paste step (ADR-0010's runbook stays the documented fallback).
//
// The handler stores nothing: the proxy holds no credential (presigned asset
// URLs are self-authorizing), and the broker keeps no pending grant — the page
// holds device_code + PKCE code_verifier in memory alongside the token.

// Endpoints from the CDSE OIDC discovery chain:
// openeo/1.2 → /credentials/oidc → providers[CDSE].issuer → .well-known/openid-configuration.
// The device/token endpoints live on the Keycloak issuer, NOT on the openEO API
// host (the latter 404s /auth/device). Verified live 2026-12-08.
const DEVICE_AUTHORIZATION_ENDPOINT =
  "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/auth/device";
const TOKEN_ENDPOINT =
  "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token";
const DEVICE_CLIENT_ID = "sh-b1c3a958-52d4-40fe-a333-153595d1c71e"; // openEO default public client
const DEVICE_SCOPE = "openid email";

// Host allowlist for the proxy: the S3 result-asset family and the CDSE API
// host's result routes, and nothing else. Checked before any DNS work;
// everything else is 403.
// The openEO API host is deliberately out of the proxy's job: it is already
// CORS-open, so the proxy is a byte pipe, not a URL hider.
const ALLOWED_HOST_SUFFIX = ".dataspace.copernicus.eu";

// CORS echo is restricted to the new public origin, the old Pages origin while
// the cutover is still reversible, and local development.
const PAGES_ORIGIN = "https://zhu181.github.io";
const SITE_ORIGIN = "https://gis.zhu12345.us.ci";
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

// Guard on the proxy arm only: enforced against Content-Length when the
// upstream declares one. A COG scene can be large but not this large.
const MAX_RESPONSE_BYTES = 1024 * 1024 * 1024;

/** `/api/health` schema version. Bumped only when the endpoint contract itself
 *  changes — not on app releases (docs/thin-backend.md §3). */
const BACKEND_API_VERSION = 1;

interface DeviceStartResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  interval?: number;
  expires_in?: number;
}

function isAllowedOrigin(origin: string | null): boolean {
  if (origin === null) return false;
  return origin === SITE_ORIGIN || origin === PAGES_ORIGIN || LOCAL_ORIGIN.test(origin);
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!isAllowedOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin!,
    Vary: "Origin",
  };
}

function isAllowedProxyHost(host: string): boolean {
  return host.endsWith(ALLOWED_HOST_SUFFIX);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64UrlEncode(verifierBytes);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge: base64UrlEncode(digest) };
}

async function handleProxyFetch(request: Request, requestUrl: URL): Promise<Response> {
  const target = requestUrl.searchParams.get("url");
  if (!target) return json({ error: "missing url parameter" }, 400, request);

  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return json({ error: "malformed url parameter" }, 400, request);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return json({ error: "unsupported protocol" }, 400, request);
  }
  // Allowlist before any fetch — this never resolves a disallowed host.
  if (!isAllowedProxyHost(parsed.hostname)) {
    return json({ error: `host not allowlisted (only *.${ALLOWED_HOST_SUFFIX})` }, 403, request);
  }

  const headers: Record<string, string> = {};
  const range = request.headers.get("range");
  if (range !== null) headers["Range"] = range; // a COG read needs 206 partial responses

  const upstream = await fetch(parsed, { headers });
  const declaredLength = upstream.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > MAX_RESPONSE_BYTES) {
    return json({ error: "upstream response exceeds size cap" }, 502, request);
  }

  // Preserve what a range-aware client needs; drop hop-by-hop noise. A
  // cross-origin reader can only see headers named in Access-Control-Expose-
  // Headers, and HttpRangeSource reads Content-Range to learn the file size.
  const responseHeaders: Record<string, string> = {
    ...corsHeaders(request),
    "Access-Control-Expose-Headers":
      "content-range, content-length, accept-ranges, etag, last-modified",
  };
  for (const name of [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders[name] = value;
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

async function handleDeviceStart(request: Request): Promise<Response> {
  const { verifier, challenge } = await generatePkcePair();
  // A server-side caller has no Origin header, so the default public client's
  // per-client origin whitelist (which blocks the browser) does not apply.
  const upstream = await fetch(DEVICE_AUTHORIZATION_ENDPOINT, {
    method: "POST",
    // Keycloak's device endpoint expects a form-encoded body (a JSON body 500s).
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: DEVICE_CLIENT_ID,
      scope: DEVICE_SCOPE,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString(),
  });
  if (!upstream.ok) {
    return json(
      {
        error: "CDSE device endpoint failed",
        status: upstream.status,
        detail: await upstream.text(),
      },
      502,
      request,
    );
  }
  const payload = (await upstream.json()) as DeviceStartResponse;
  if (!payload.device_code || !payload.user_code || !payload.verification_uri) {
    return json({ error: "CDSE device endpoint response missing fields" }, 502, request);
  }
  // Fully stateless: the page receives the pending grant plus the PKCE verifier
  // and holds all of it in memory. The Worker keeps nothing.
  return json(
    {
      device_code: payload.device_code,
      user_code: payload.user_code,
      verification_uri: payload.verification_uri,
      verification_uri_complete: payload.verification_uri_complete,
      interval: payload.interval ?? 5,
      expires_in: payload.expires_in,
      code_verifier: verifier,
    },
    200,
    request,
  );
}

async function handleDeviceToken(request: Request): Promise<Response> {
  let body: { device_code?: string; code_verifier?: string };
  try {
    body = (await request.json()) as { device_code?: string; code_verifier?: string };
  } catch {
    return json({ error: "malformed JSON body" }, 400, request);
  }
  if (!body.device_code || !body.code_verifier) {
    return json({ error: "device_code and code_verifier are required" }, 400, request);
  }
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: body.device_code,
    client_id: DEVICE_CLIENT_ID,
    code_verifier: body.code_verifier,
  });
  // Status is relayed as-is: a 400 with authorization_pending or slow_down is
  // expected polling traffic, not an error the page should surface as failure.
  const upstream = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      ...corsHeaders(request),
    },
  });
}

function json(payload: unknown, status: number, request: Request): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

async function handle(request: Request): Promise<Response> {
  const requestUrl = new URL(request.url);
  const preflight = request.method === "OPTIONS" && isAllowedOrigin(request.headers.get("origin"));
  if (preflight) {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders(request),
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Range",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  if (requestUrl.pathname === "/api/health") {
    // Stage-2 discovery probe (docs/thin-backend.md §3): discovery only keeps a
    // backend that answers this. The version tracks the endpoint contract.
    return json({ version: BACKEND_API_VERSION }, 200, request);
  }
  if (requestUrl.pathname === "/api/fetch" && request.method === "GET") {
    return handleProxyFetch(request, requestUrl);
  }
  if (requestUrl.pathname === "/api/device/start" && request.method === "POST") {
    return handleDeviceStart(request);
  }
  if (requestUrl.pathname === "/api/device/token" && request.method === "POST") {
    return handleDeviceToken(request);
  }
  return json({ error: "not found" }, 404, request);
}

// Workers-shaped default export: `export default { fetch }` drops into a
// Cloudflare Worker module unchanged (env parameter added there, unused here).
export default { fetch: (request: Request) => handle(request) };
