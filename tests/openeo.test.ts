// ctx.openeo against a stubbed network (docs/ctx-api.md §6). The real backend
// needs a pasted token, so the wire shapes are pinned here from the #6/#14
// probes: /me, /collections, /jobs (+ OpenEO-Identifier), /jobs/{id}/logs,
// /jobs/{id}/results (legacy assets map and the canonical STAC item link).

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createOpenEoApi,
  OPENEO_AUTH_PREFIX,
  OPENEO_BACKEND,
} from "../src/worker/runner/openeo.ts";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

const token = (expOffsetSeconds: number): string => {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ exp: Math.floor(Date.now() / 1000) + expOffsetSeconds }),
    "sig",
  ].join(".");
};

let calls: Call[] = [];
let routes: Record<string, () => Response>;

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

/** Route keys are written as if the backend were at "/", so the versioned
 *  prefix CDSE serves under is stripped before matching. */
const apiPath = (pathname: string): string =>
  pathname.slice(new URL(OPENEO_BACKEND).pathname.replace(/\/$/, "").length) || "/";

/** Everything the runtime logged — the job-continuity slice rides on it. */
let logged: { level: string; message: string; data?: unknown }[] = [];

function api(tokenValue: string | null = null): ReturnType<typeof createOpenEoApi> {
  const record = (level: string) => (message: string, data?: unknown) => {
    logged.push({ level, message, data });
  };
  return createOpenEoApi({
    getToken: () => tokenValue,
    checkCancel: () => {},
    log: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
      progress: () => {},
    },
  });
}

beforeEach(() => {
  calls = [];
  routes = {};
  logged = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const parsed = new URL(url);
      calls.push({
        url,
        method: init.method ?? "GET",
        headers,
        body: typeof init.body === "string" ? init.body : null,
      });
      const key = `${init.method ?? "GET"} ${apiPath(parsed.pathname)}`;
      const handler = routes[key];
      if (handler === undefined) throw new Error(`unrouted request: ${key}`);
      return handler();
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ctx.openeo", () => {
  it("refuses an expired token without a request", async () => {
    const stale = token(-60);
    await expect(api(stale).connect()).rejects.toMatchObject({
      code: "OPONEO_AUTH",
      message: "that token expired",
    });
    expect(calls).toEqual([]);
  });

  // Both values were wrong once, and unit tests could not tell: the suite
  // stubbed fetch, so a bad base URL only 404'd on somebody's real token.
  // Pinned against live CDSE on 2026-12-09 (`/openeo/1.2/me` returns 200 with
  // `Bearer oidc/CDSE/<token>`; the bare host returns 404 without CORS, which
  // a browser reports as `Failed to fetch`).
  it("pins the CDSE base path and the OIDC session scheme", () => {
    expect(OPENEO_BACKEND).toBe("https://openeo.dataspace.copernicus.eu/openeo/1.2");
    expect(OPENEO_AUTH_PREFIX).toBe("oidc/CDSE/");
  });

  it("connects with the session token, sends it only as a bearer header, and reports the user", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "f342eadd-1", name: "someone" });
    const result = await api(live).connect();
    expect(result).toEqual({ user: "f342eadd-1", backend: OPENEO_BACKEND });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${OPENEO_AUTH_PREFIX}${live}`);
    expect(calls[0]!.url).toBe(`${OPENEO_BACKEND}/me`);
    expect(calls[0]!.url).not.toContain(live); // never in a URL
  });

  it("maps 401 to OPONEO_AUTH and forgets the session", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ code: "AuthenticationRequired" }, { status: 401 });
    const openeo = api(live);
    await expect(openeo.connect()).rejects.toMatchObject({ code: "OPONEO_AUTH" });
    // A second call re-throws not-connected rather than retrying a dead token.
    await expect(openeo.collections()).rejects.toMatchObject({ code: "OPONEO_AUTH" });
  });

  it("requires connect() before collections()", async () => {
    const unconnected = api(null);
    await expect(unconnected.collections()).rejects.toMatchObject({
      code: "OPONEO_AUTH",
      message: "ctx.openeo: not connected",
    });
  });

  it("lists collections, flattening translated titles", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["GET /collections"] = () =>
      json({
        collections: [
          { id: "SENTINEL2_L2A", title: { en: "Sentinel-2 L2A" } },
          { id: "SENTINEL1_GRD", title: "Sentinel-1 GRD" },
        ],
      });
    const openeo = api(live);
    await openeo.connect();
    expect(await openeo.collections()).toEqual([
      { id: "SENTINEL2_L2A", title: "Sentinel-2 L2A" },
      { id: "SENTINEL1_GRD", title: "Sentinel-1 GRD" },
    ]);
  });

  it("submits a job, reads the id from OpenEO-Identifier, and starts it", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () =>
      json({}, { status: 201, headers: { "OpenEO-Identifier": "j-abc" } });
    routes["POST /jobs/j-abc/results"] = () => new Response(null, { status: 202 });
    const openeo = api(live);
    await openeo.connect();
    const job = await openeo.submit({
      process_graph: { ndvi1: { process_id: "ndvi", arguments: {}, result: true } },
      title: "mine",
    });
    expect(job.id).toBe("j-abc");
    const create = calls.find((call) => call.method === "POST" && call.url.endsWith("/jobs"))!;
    const body = JSON.parse(create.body ?? "{}") as {
      title: string;
      process: { process_graph: Record<string, { process_id: string }> };
    };
    // The script's flat graph is nested under `process`: CDSE 1.2 answers a
    // flat body with 400 ProcessGraphMissing.
    expect(body.title).toBe("mine");
    expect(body.process.process_graph.ndvi1?.process_id).toBe("ndvi");
    expect(calls.map((call) => `${call.method} ${apiPath(new URL(call.url).pathname)}`)).toEqual([
      "GET /me",
      "POST /jobs",
      "POST /jobs/j-abc/results",
    ]);
  });

  it("polls status, maps CDSE's transient states, and lists logs", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () =>
      json({ id: "j-1" }, { status: 201, headers: { "OpenEO-Identifier": "j-1" } });
    routes["POST /jobs/j-1/results"] = () => new Response(null, { status: 202 });
    let status = "posting";
    routes["GET /jobs/j-1"] = () => json({ id: "j-1", status });
    routes["GET /jobs/j-1/logs"] = () =>
      json({
        logs: [{ level: "info", message: "Job started" }, { message: "no level" }],
      });
    const openeo = api(live);
    await openeo.connect();
    const job = await openeo.submit({
      process_graph: { n: { process_id: "ndvi", arguments: {} } },
    });
    expect(await job.status()).toBe("running");
    status = "finished";
    expect(await job.status()).toBe("finished");
    expect(await job.logs()).toEqual(["info: Job started", "no level"]);
  });

  it("refuses result() before the job finished", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () => json({}, { status: 201, headers: { "OpenEO-Identifier": "j-2" } });
    routes["POST /jobs/j-2/results"] = () => new Response(null, { status: 202 });
    routes["GET /jobs/j-2"] = () => json({ status: "running" });
    const openeo = api(live);
    await openeo.connect();
    const job = await openeo.submit({
      process_graph: { n: { process_id: "ndvi", arguments: {} } },
    });
    await expect(job.result()).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("normalises the legacy assets map into a StacItem with openeo provenance", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () => json({}, { status: 201, headers: { "OpenEO-Identifier": "j-3" } });
    routes["POST /jobs/j-3/results"] = () => new Response(null, { status: 202 });
    routes["GET /jobs/j-3"] = () => json({ status: "finished" });
    routes["GET /jobs/j-3/results"] = () =>
      json({
        assets: {
          openEO_2025: { href: "https://s3.example/x.tif", type: "image/tiff" },
        },
        links: [],
      });
    const openeo = api(live);
    await openeo.connect();
    const item = await (
      await openeo.submit({ process_graph: { n: { process_id: "ndvi", arguments: {} } } })
    ).result();
    expect(item.id).toBe("openeo-j-3");
    expect(item.properties.processed_by).toBe("openeo");
    expect(item.assets.openEO_2025?.href).toBe("https://s3.example/x.tif");
  });

  it("prefers the canonical STAC item behind the results link", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () => json({}, { status: 201, headers: { "OpenEO-Identifier": "j-4" } });
    routes["POST /jobs/j-4/results"] = () => new Response(null, { status: 202 });
    routes["GET /jobs/j-4"] = () => json({ status: "finished" });
    routes["GET /jobs/j-4/results"] = () =>
      json({ links: [{ rel: "item", href: `${OPENEO_BACKEND}/jobs/j-4/results/item` }] });
    routes["GET /jobs/j-4/results/item"] = () =>
      json({
        type: "Feature",
        id: "j-4-item",
        collection: "SENTINEL2_L2A",
        bbox: [13, 52, 13.01, 52.01],
        geometry: null,
        properties: { datetime: "2025-06-03T00:00:00Z" },
        assets: { openEO_2025: { href: "https://s3.example/x.tif" } },
      });
    const openeo = api(live);
    await openeo.connect();
    const item = await (
      await openeo.submit({ process_graph: { n: { process_id: "ndvi", arguments: {} } } })
    ).result();
    expect(item.id).toBe("j-4-item");
    expect(item.bbox).toEqual([13, 52, 13.01, 52.01]);
    expect(item.properties.processed_by).toBe("openeo");
  });

  it("cancels with DELETE and drops the session on disconnect", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () => json({}, { status: 201, headers: { "OpenEO-Identifier": "j-5" } });
    routes["POST /jobs/j-5/results"] = () => new Response(null, { status: 202 });
    routes["DELETE /jobs/j-5"] = () => new Response(null, { status: 204 });
    const openeo = api(live);
    await openeo.connect();
    const job = await openeo.submit({
      process_graph: { n: { process_id: "ndvi", arguments: {} } },
    });
    await job.cancel();
    expect(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/jobs/j-5"))).toBe(
      true,
    );
    openeo.disconnect();
    await expect(openeo.collections()).rejects.toMatchObject({ code: "OPONEO_AUTH" });
  });
});

// ADR-0015: a job id outlives the tab. `submit()` announces the id so the
// shell can store it, and `job(id)` walks the tail of the chain — status,
// logs, result — without ever creating a second job.
describe("ctx.openeo job continuity (ADR-0015)", () => {
  it("announces a submitted job as a structured log payload", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () => json({}, { status: 201, headers: { "OpenEO-Identifier": "j-9" } });
    routes["POST /jobs/j-9/results"] = () => new Response(null, { status: 202 });
    const openeo = api(live);
    await openeo.connect();
    await openeo.submit({
      title: "NDVI over the drawn AOI",
      process_graph: { n: { process_id: "ndvi", arguments: {} } },
    });
    const event = logged.find(
      (entry) => (entry.data as { kind?: string } | undefined)?.kind === "openeo-job",
    );
    expect(event).toBeDefined();
    expect(event!.message).toContain("j-9");
    const stored = (event!.data as { job: { id: string; title: string; submittedAt: string } }).job;
    expect(stored.id).toBe("j-9");
    expect(stored.title).toBe("NDVI over the drawn AOI");
    expect(Number.isNaN(Date.parse(stored.submittedAt))).toBe(false);
  });

  it("defaults a missing title to one the panel can show", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["POST /jobs"] = () => json({}, { status: 201, headers: { "OpenEO-Identifier": "j-8" } });
    routes["POST /jobs/j-8/results"] = () => new Response(null, { status: 202 });
    const openeo = api(live);
    await openeo.connect();
    await openeo.submit({ process_graph: { n: { process_id: "ndvi", arguments: {} } } });
    const event = logged.find(
      (entry) => (entry.data as { kind?: string } | undefined)?.kind === "openeo-job",
    );
    const stored = (event!.data as { job: { title: string } }).job;
    expect(stored.title.startsWith("cloud-wasm-gis ")).toBe(true);
  });

  it("re-attaches to an existing job without submitting another", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    routes["GET /jobs/j-old"] = () => json({ id: "j-old", status: "running" });
    routes["GET /jobs/j-old/logs"] = () => json({ logs: [{ level: "info", message: "started" }] });
    const openeo = api(live);
    await openeo.connect();
    const job = openeo.job("  j-old  ");
    expect(job.id).toBe("j-old");
    expect(await job.status()).toBe("running");
    expect(await job.logs()).toEqual(["info: started"]);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("refuses an empty id, and refuses any id without a session", async () => {
    const live = token(3600);
    routes["GET /me"] = () => json({ user_id: "u" });
    const openeo = api(live);
    await openeo.connect();
    expect(() => openeo.job("   ")).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }) as unknown as Error,
    );
    // A fresh api has no session: the id alone never authorises anything.
    expect(() => api(live).job("j-old")).toThrow(
      expect.objectContaining({ code: "OPONEO_AUTH" }) as unknown as Error,
    );
  });
});
