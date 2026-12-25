// What ctx.stac.search actually sends (#74): the Explorer's controls become
// request fields, so the catalogue does the ordering and paging — the panel
// never re-sorts what the script asked for. Offline: fetch is stubbed and the
// JSON body is the assertion.

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { LogApi } from "../src/editor/ctx.d.ts";
import { createStacApi } from "../src/worker/runner/stac.ts";
import type { StacItem } from "../src/worker/protocol.ts";

const silentLog = (): LogApi & { calls: { message: string; data?: unknown }[] } => {
  const calls: { message: string; data?: unknown }[] = [];
  return {
    calls,
    debug() {},
    info(message, data) {
      calls.push({ message, ...(data === undefined ? {} : { data }) });
    },
    warn() {},
    error() {},
    progress() {},
  };
};

function stac() {
  return createStacApi({
    checkCancel() {},
    log: silentLog(),
    signal: new AbortController().signal,
  });
}

function reply(features: unknown[], context?: { matched: number }, next?: string) {
  const body = JSON.stringify({
    type: "FeatureCollection",
    features,
    ...(context === undefined ? {} : { context }),
    ...(next === undefined
      ? {}
      : { links: [{ rel: "next", href: `https://earth-search.test/search?token=${next}` }] }),
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

function item(id: string): unknown {
  return {
    type: "Feature",
    id,
    collection: "sentinel-2-l2a",
    bbox: [10, 49, 11, 50],
    geometry: null,
    properties: { datetime: "2024-06-01T00:00:00Z" },
    assets: { visual: { href: `https://e84.test/${id}.tif` } },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The JSON body a stubbed fetch was called with. */
function bodyOf(mock: { mock: { calls: unknown[][] } }, call = 0): Record<string, unknown> {
  const init = mock.mock.calls[call]?.[1] as RequestInit | undefined;
  return JSON.parse(init?.body as string) as Record<string, unknown>;
}

describe("ctx.stac.search request body (#74)", () => {
  it("sends sortby as the catalogue's {field, direction} array", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply([item("a")]));
    vi.stubGlobal("fetch", fetchMock);
    await stac().search({
      bbox: [10, 49, 11, 50],
      datetime: "2024-01-01/2024-12-31",
      sortby: [{ field: "properties.eo:cloud_cover", direction: "asc" }],
    });
    const body = bodyOf(fetchMock);
    expect(body.sortby).toEqual([{ field: "properties.eo:cloud_cover", direction: "asc" }]);
    // The default collection and the widened datetime ride along unchanged.
    expect(body.collections).toEqual(["sentinel-2-l2a"]);
    expect(body.datetime).toBe("2024-01-01T00:00:00Z/2024-12-31T23:59:59Z");
  });

  it("sends no sortby when none was asked for", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply([item("a")]));
    vi.stubGlobal("fetch", fetchMock);
    await stac().search({ bbox: [10, 49, 11, 50] });
    expect(bodyOf(fetchMock)).not.toHaveProperty("sortby");
  });

  it("returns the catalogue's next cursor, and accepts it back for page two", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      reply([item("a")], undefined, "tok-2"),
    );
    vi.stubGlobal("fetch", fetchMock);
    const first = await stac().search({ bbox: [10, 49, 11, 50] });
    expect(first.next).toBe("tok-2");

    const second = vi.fn(async (_url: string, _init?: RequestInit) =>
      reply([item("b")], { matched: 40 }),
    );
    vi.stubGlobal("fetch", second);
    const page = await stac().search({
      bbox: [10, 49, 11, 50],
      sortby: [{ field: "datetime", direction: "desc" }],
      cursor: first.next,
    });
    expect(bodyOf(second).token).toBe("tok-2");
    expect(page.items.map((found: StacItem) => found.id)).toEqual(["b"]);
    // matched is the catalogue's total, not the page size — the panel's count.
    expect(page.matched).toBe(40);
  });

  it("counts the unreadable items for the results panel (#73)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply([
          item("readable"),
          {
            ...(item("s3-only") as Record<string, unknown>),
            assets: { data: { href: "s3://bucket/s3-only.tif" } },
          },
        ]),
      ),
    );
    const log = silentLog();
    const api = createStacApi({
      checkCancel() {},
      log,
      signal: new AbortController().signal,
    });
    await api.search({ bbox: [10, 49, 11, 50] });
    const line = log.calls.find(
      (call) => (call.data as { kind?: string } | undefined)?.kind === "stac-items",
    );
    const unreadable = (line === undefined ? undefined : line.data) as
      | { unreadable: number }
      | undefined;
    expect(unreadable?.unreadable).toBe(1);
  });
});
