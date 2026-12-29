// Which URL each asset read goes through (docs/thin-backend.md §3, the
// two-way criterion): CDSE's presigned S3 hosts refuse the CORS preflight a
// Range request triggers, so with a backend configured those reads are routed
// through its /api/fetch byte proxy; CORS-open hosts — including the openEO API
// itself — are fetched directly. Without a backend nothing is rewritten, so a
// backend-less deploy fails exactly as documented instead of half-working.

import { describe, expect, it } from "vite-plus/test";
import type { LogApi } from "../src/editor/ctx.d.ts";
import { assetUrl, createRasterApi, type RasterRuntime } from "../src/worker/runner/raster.ts";
import { buildPlainGeoTiff } from "./helpers/plain-geotiff.ts";

const BYTES = buildPlainGeoTiff();
const BACKEND = "http://localhost:5173";
const CDSE_ASSET =
  "https://s3.waw3-1.openeo.v1.dataspace.copernicus.eu/tmp/user/abc/S2/result.tif?X-Amz-Signature=deadbeef";

const log: LogApi = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  progress: () => {},
};

const runtime = (overrides: Partial<RasterRuntime> = {}): RasterRuntime => ({
  checkCancel: () => {},
  signal: new AbortController().signal,
  log,
  memoryBudget: 64 * 1024 * 1024,
  ...overrides,
});

describe("assetUrl", () => {
  it("leaves the href alone when no backend is configured", () => {
    expect(assetUrl(CDSE_ASSET, null)).toBe(CDSE_ASSET);
    expect(assetUrl(CDSE_ASSET, undefined)).toBe(CDSE_ASSET);
  });

  it("routes a presigned CDSE asset through the byte proxy", () => {
    expect(assetUrl(CDSE_ASSET, BACKEND)).toBe(
      `${BACKEND}/api/fetch?url=${encodeURIComponent(CDSE_ASSET)}`,
    );
  });

  it("treats the empty string as the same-origin byte proxy", () => {
    expect(assetUrl(CDSE_ASSET, "")).toBe(`/api/fetch?url=${encodeURIComponent(CDSE_ASSET)}`);
  });

  it("keeps CORS-open hosts direct, including the openEO API", () => {
    const api = "https://openeo.dataspace.copernicus.eu/openeo/1.2/result";
    expect(assetUrl(api, BACKEND)).toBe(api);
    const github = "https://raw.githubusercontent.com/x/y/main/scene.tif";
    expect(assetUrl(github, BACKEND)).toBe(github);
    // A lookalike host that is not under the dataspace suffix stays direct.
    expect(assetUrl("https://dataspace.copernicus.eu.evil.test/a.tif", BACKEND)).toBe(
      "https://dataspace.copernicus.eu.evil.test/a.tif",
    );
  });

  it("leaves an unparsable href untouched", () => {
    expect(assetUrl("not a url", BACKEND)).toBe("not a url");
  });

  it("proxies a custom CORS-closed host only when a backend is configured", () => {
    const custom = "https://dem.example.test/tiles/33.tif";
    expect(assetUrl(custom, BACKEND, [".example.test"])).toBe(
      `${BACKEND}/api/fetch?url=${encodeURIComponent(custom)}`,
    );
    expect(assetUrl(custom, null, [".example.test"])).toBe(custom);
    expect(assetUrl(custom, undefined, [".example.test"])).toBe(custom);
  });
});

describe("raster reads through the proxy", () => {
  const item = {
    id: "item-1",
    type: "Feature",
    assets: { render: { href: CDSE_ASSET } },
  } as unknown as Parameters<ReturnType<typeof createRasterApi>["load"]>[0];

  it("load() fetches the proxy URL, not the CORS-closed host", async () => {
    const requested: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response(BYTES.slice(0));
    }) as typeof fetch;
    try {
      const api = createRasterApi(runtime({ backendUrl: BACKEND }));
      const loaded = await api.load(item, { asset: "render" });
      expect(loaded.bytes).toBe(BYTES.byteLength);
      expect(requested).toEqual([`${BACKEND}/api/fetch?url=${encodeURIComponent(CDSE_ASSET)}`]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("load() goes direct without a backend", async () => {
    const requested: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response(BYTES.slice(0));
    }) as typeof fetch;
    try {
      await createRasterApi(runtime()).load(item, { asset: "render" });
      expect(requested).toEqual([CDSE_ASSET]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
