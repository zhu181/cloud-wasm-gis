import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import backend from "../server/backend.ts";

// Unit tests for the thin-backend handler (ADR-0011 / #16). All network access
// is stubbed: the allowlist test in particular must prove no DNS work happens
// (upstream fetch is never called).

const ORIGINAL_FETCH = globalThis.fetch;
let upstream: ReturnType<typeof vi.fn>;

function apiRequest(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost${path}`, init);
}

beforeEach(() => {
  upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("proxy /api/fetch", () => {
  it("rejects a disallowed host with 403 before any DNS work", async () => {
    const response = await backend.fetch(
      apiRequest("/api/fetch?url=https://evil.example.com/scene.tif"),
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects a missing or malformed url parameter", async () => {
    expect((await backend.fetch(apiRequest("/api/fetch"))).status).toBe(400);
    expect((await backend.fetch(apiRequest("/api/fetch?url=%3A%2F%2Fbad"))).status).toBe(400);
    expect(
      (
        await backend.fetch(
          apiRequest("/api/fetch?url=ftp://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/x"),
        )
      ).status,
    ).toBe(400);
  });

  it("allows a dataspace host and preserves Range passthrough", async () => {
    const target = "https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/tmp/user/result.tif";
    upstream.mockResolvedValue(
      new Response("part", {
        status: 206,
        headers: {
          "Content-Type": "image/tiff; application=geotiff; profile=cloud-optimized",
          "Content-Range": "bytes 1000-1999/8000",
          "Accept-Ranges": "bytes",
        },
      }),
    );
    const response = await backend.fetch(
      apiRequest(`/api/fetch?url=${encodeURIComponent(target)}`, {
        headers: { Range: "bytes=1000-1999" },
      }),
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 1000-1999/8000");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    // Cross-origin readers must be able to see the range headers.
    expect(response.headers.get("access-control-expose-headers")).toContain("content-range");
    const call = upstream.mock.calls[0]!;
    expect(String(call[0])).toBe(target);
    expect((call[1] as RequestInit).headers).toMatchObject({ Range: "bytes=1000-1999" });
  });

  it("echoes the CORS origin only when allowlisted", async () => {
    const target = "https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/x.tif";
    upstream.mockResolvedValue(new Response("x", { status: 200 }));

    const local = await backend.fetch(
      apiRequest(`/api/fetch?url=${encodeURIComponent(target)}`, {
        headers: { Origin: "http://localhost:5173" },
      }),
    );
    expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");

    const evil = await backend.fetch(
      apiRequest(`/api/fetch?url=${encodeURIComponent(target)}`, {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rejects an oversized declared response", async () => {
    const target = "https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/huge.tif";
    upstream.mockResolvedValue(
      new Response("x", { headers: { "Content-Length": String(2 ** 40) } }),
    );
    const response = await backend.fetch(
      apiRequest(`/api/fetch?url=${encodeURIComponent(target)}`),
    );
    expect(response.status).toBe(502);
  });
});

describe("device broker", () => {
  const cdseDeviceResponse = {
    device_code: "dc-1",
    user_code: "AB12-CD34",
    verification_uri: "https://editor.openeo.org/device",
    interval: 5,
    expires_in: 600,
  };

  it("starts a device grant and returns a verifier whose challenge matches", async () => {
    upstream.mockResolvedValue(Response.json(cdseDeviceResponse, { status: 200 }));
    const response = await backend.fetch(apiRequest("/api/device/start", { method: "POST" }));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
      interval: number;
      code_verifier: string;
    };
    expect(payload.device_code).toBe("dc-1");
    expect(payload.user_code).toBe("AB12-CD34");
    expect(payload.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // The challenge sent to CDSE must be S256(verifier). Keycloak expects a
    // form-encoded body, so parse it as URLSearchParams.
    const sent = new URLSearchParams(upstream.mock.calls[0]![1].body as string);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(payload.code_verifier),
    );
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(sent.get("code_challenge_method")).toBe("S256");
    expect(sent.get("code_challenge")).toBe(challenge);
  });

  it("fails cleanly when CDSE refuses the device grant", async () => {
    upstream.mockResolvedValue(new Response('{"error":"unauthorized_client"}', { status: 400 }));
    const response = await backend.fetch(apiRequest("/api/device/start", { method: "POST" }));
    expect(response.status).toBe(502);
  });

  it("relays the token poll as-is, including expected 400 pending responses", async () => {
    upstream.mockResolvedValue(
      Response.json({ access_token: "tok", token_type: "Bearer" }, { status: 200 }),
    );
    const ok = await backend.fetch(
      apiRequest("/api/device/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: "dc-1", code_verifier: "v".repeat(43) }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { access_token: string }).access_token).toBe("tok");

    upstream.mockResolvedValue(Response.json({ error: "authorization_pending" }, { status: 400 }));
    const pending = await backend.fetch(
      apiRequest("/api/device/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: "dc-1", code_verifier: "v".repeat(43) }),
      }),
    );
    expect(pending.status).toBe(400);
    expect(((await pending.json()) as { error: string }).error).toBe("authorization_pending");
  });

  it("rejects a token poll missing required fields", async () => {
    const response = await backend.fetch(
      apiRequest("/api/device/token", {
        method: "POST",
        body: JSON.stringify({ device_code: "dc-1" }),
      }),
    );
    expect(response.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("misc", () => {
  it("reports its API version at /api/health without touching upstream", async () => {
    const response = await backend.fetch(apiRequest("/api/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 1 });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("answers CORS preflight for the site origin", async () => {
    const response = await backend.fetch(
      apiRequest("/api/fetch", {
        method: "OPTIONS",
        headers: { Origin: "https://gis.zhu12345.us.ci" },
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://gis.zhu12345.us.ci");
  });

  it("does not echo the retired Pages origin", async () => {
    const response = await backend.fetch(
      apiRequest("/api/fetch", {
        method: "OPTIONS",
        headers: { Origin: "https://zhu181.github.io" },
      }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("404s unknown routes", async () => {
    expect((await backend.fetch(apiRequest("/api/nope"))).status).toBe(404);
  });
});
