import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { discoverBackend, resetWarnOnceForTests } from "../src/backend-config.ts";

// Discovery must degrade silently to "no backend" on any failure (ADR-0011 Q14).

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  resetWarnOnceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("discoverBackend", () => {
  it("returns null on 404 (the normal no-backend case)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    expect(await discoverBackend("/cloud-wasm-gis/")).toBeNull();
  });

  it("returns null on malformed JSON or a malformed payload", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{oops", { status: 200 })));
    expect(await discoverBackend("/cloud-wasm-gis/")).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ wrong: "shape" })));
    expect(await discoverBackend("/cloud-wasm-gis/")).toBeNull();
  });

  it("returns null when the network itself fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network down")));
    expect(await discoverBackend("/cloud-wasm-gis/")).toBeNull();
  });

  it("parses and normalises a valid config", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ backendUrl: "http://localhost:5173/" })),
    );
    expect(await discoverBackend("/cloud-wasm-gis/")).toEqual({
      backendUrl: "http://localhost:5173",
    });
  });

  it("warns at most once", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(new Response("", { status: 404 }))
        .mockResolvedValueOnce(new Response("", { status: 404 })),
    );
    await discoverBackend("/cloud-wasm-gis/");
    await discoverBackend("/cloud-wasm-gis/");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
