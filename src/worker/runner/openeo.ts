// ctx.openeo — the M3 token-in bridge (docs/ctx-api.md §6, ADR-0010).
//
// The page holds the pasted token; the token reaches this worker with the `init`
// / `openEOConnect` messages and lives in the run hooks. `connect()` hands it to
// the API here and never returns it, so a script can act on CDSE but cannot
// print, stash or exfiltrate the credential. Nothing in this module logs it: no
// URL carries it, every message is a fixed string.

import { isTokenExpired } from "../../token.ts";
import type { JobHandle, LogApi, OpenEoApi, ProcessGraph } from "../../editor/ctx.d.ts";
import type { StacItem } from "../protocol.ts";
import { CtxError, networkError, toCtxError } from "./errors.ts";
import { normalizeStacItem } from "./stac.ts";

/** Copernicus Data Space Ecosystem — the only backend M3 targets (ADR-0010).
 *  The API is served under a versioned path: the bare host answers 404 for
 *  `/collections`, and that 404 carries no CORS header, so a browser sees it as
 *  `Failed to fetch` rather than as an error status. The version comes from
 *  `/.well-known/openeo`; 1.2 is the current one. */
export const OPENEO_BACKEND = "https://openeo.dataspace.copernicus.eu/openeo/1.2";

/** CDSE wants the access token inside the openEO OIDC session scheme, not as a
 *  bare bearer: `Bearer <token>` is 403 on `/me` with a perfectly valid token,
 *  while `Bearer oidc/CDSE/<token>` is 200 (docs/openeo-device-login.md §3b,
 *  verified against a live device-flow token). */
export const OPENEO_AUTH_PREFIX = "oidc/CDSE/";

/** openEO's five job states, plus the transient ones CDSE reports. */
type WireStatus = string;
const STATUS_MAP: Record<string, "queued" | "running" | "finished" | "error" | "canceled"> = {
  created: "queued",
  queued: "queued",
  posting: "running",
  running: "running",
  finished: "finished",
  error: "error",
  canceled: "canceled",
  cancelled: "canceled",
};

interface OpenEoRuntime {
  /** The session token from the paste box, or null before a login. */
  getToken(): string | null;
  /** Cooperative cancel check (docs/ctx-api.md §7). */
  checkCancel(): void;
  /** The run's console bridge. `submit` reports the new job through it, with
   *  structured data the page reads to remember the id (the same shape
   *  ctx.stac.search uses for results — docs/worker-protocol.md §2). */
  log: LogApi;
}

/** Coerce a JSON field that should be a string without tripping strict lint. */
const asText = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

const authError = (detail: string): CtxError =>
  new CtxError(`openEO refused the request: ${detail}`, {
    code: "OPONEO_AUTH",
    hint: "paste a fresh token in the login panel, then call ctx.openeo.connect() again",
  });

const notConnected = (): CtxError =>
  new CtxError("ctx.openeo: not connected", {
    code: "OPONEO_AUTH",
    hint: "paste a token in the login panel (or pass one to connect), then call connect()",
  });

function statusOf(raw: WireStatus): "queued" | "running" | "finished" | "error" | "canceled" {
  const mapped = STATUS_MAP[raw];
  if (mapped !== undefined) return mapped;
  throw new CtxError(`unknown openEO job status "${raw}"`, {
    code: "INTERNAL",
    cause: raw,
    hint: "report this: the backend grew a state the mapping does not know",
  });
}

/** ADR-0005: a result payload is either a STAC Feature or the legacy
 *  `{ assets, links }` shape; both normalise to an item with `processed_by:
 *  "openeo"` and the presigned asset hrefs untouched. */
function resultItem(payload: Record<string, unknown>, jobId: string): StacItem {
  const feature =
    payload.type === "Feature"
      ? payload
      : { type: "Feature", id: `openeo-${jobId}`, collection: "openeo", ...payload };
  const item = normalizeStacItem(feature as Record<string, unknown>);
  return {
    ...item,
    collection: item.collection === "" ? "openeo" : item.collection,
    properties: { ...item.properties, processed_by: "openeo", job: jobId },
  };
}

export function createOpenEoApi(rt: OpenEoRuntime): OpenEoApi {
  /** Resolved on connect: the token plus what /me said about it. */
  let session: { token: string; user: string; backend: string } | null = null;

  async function call(
    path: string,
    init: RequestInit = {},
    token = session?.token,
  ): Promise<Response> {
    rt.checkCancel();
    if (token === undefined || token === null || token === "") throw notConnected();
    const headers = new Headers(init.headers);
    headers.set("Accept", headers.get("Accept") ?? "application/json");
    headers.set("Authorization", `Bearer ${OPENEO_AUTH_PREFIX}${token}`);
    let response: Response;
    try {
      response = await fetch(`${OPENEO_BACKEND}${path}`, { ...init, headers });
    } catch (e) {
      throw toCtxError(e, "NETWORK");
    }
    if (response.status === 401 || response.status === 403) {
      session = null; // the credential is dead; force an explicit re-connect
      throw authError(`HTTP ${response.status}`);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw networkError(
        `openEO ${init.method ?? "GET"} ${path} → HTTP ${response.status}`,
        detail.slice(0, 300) || undefined,
      );
    }
    return response;
  }

  const requireSession = (): { token: string; user: string; backend: string } => {
    if (session === null) throw notConnected();
    return session;
  };

  /** GET /jobs/{id} → the raw job document. */
  async function job(jobId: string): Promise<Record<string, unknown>> {
    const response = await call(`/jobs/${jobId}`);
    return (await response.json()) as Record<string, unknown>;
  }

  function handle(jobId: string): JobHandle {
    return {
      id: jobId,
      async status() {
        const doc = await job(jobId);
        return statusOf(asText(doc.status));
      },
      async logs() {
        const response = await call(`/jobs/${jobId}/logs`);
        const payload = (await response.json()) as { logs?: unknown };
        const lines = Array.isArray(payload.logs) ? payload.logs : [];
        return lines.map((line) => {
          const entry = line as { level?: unknown; message?: unknown };
          const message = typeof entry.message === "string" ? entry.message : String(line);
          return typeof entry.level === "string" ? `${entry.level}: ${message}` : message;
        });
      },
      async result() {
        const state = statusOf(asText((await job(jobId)).status));
        if (state !== "finished") {
          throw new CtxError(`job ${jobId} is ${state}, not finished`, {
            code: "INVALID_INPUT",
            hint: 'await status() until it returns "finished" before reading the result',
          });
        }
        const response = await call(`/jobs/${jobId}/results`);
        const payload = (await response.json()) as Record<string, unknown>;
        const links = Array.isArray(payload.links) ? payload.links : [];
        const itemLink = links.find((link) => (link as { rel?: unknown }).rel === "item") as
          | { href?: unknown }
          | undefined;
        if (typeof itemLink?.href === "string") {
          // The canonical STAC item — richer than the legacy assets map.
          const itemResponse = await call(asText(itemLink.href).replace(OPENEO_BACKEND, ""));
          return resultItem((await itemResponse.json()) as Record<string, unknown>, jobId);
        }
        return resultItem(payload, jobId);
      },
      async cancel() {
        await call(`/jobs/${jobId}`, { method: "DELETE" });
      },
    };
  }

  return {
    async connect(accessToken) {
      const token = accessToken ?? rt.getToken() ?? "";
      if (token === "") throw notConnected();
      // Refuse a dead token before spending a request on it (ctx-api §6).
      if (isTokenExpired(token)) {
        throw new CtxError("that token expired", {
          code: "OPONEO_AUTH",
          hint: "re-run the device-flow command (docs/openeo-device-login.md) and paste the new token",
        });
      }
      const response = await call("/me", {}, token);
      const me = (await response.json()) as { user_id?: unknown; name?: unknown };
      const user = typeof me.user_id === "string" ? me.user_id : asText(me.name);
      session = { token, user, backend: OPENEO_BACKEND };
      return { user, backend: OPENEO_BACKEND };
    },

    async collections() {
      requireSession();
      const response = await call("/collections");
      const payload = (await response.json()) as { collections?: unknown };
      const list = Array.isArray(payload.collections) ? payload.collections : [];
      return list.map((entry) => {
        const collection = entry as { id?: unknown; title?: unknown };
        const rawTitle = collection.title;
        const title =
          typeof rawTitle === "string"
            ? rawTitle
            : rawTitle && typeof rawTitle === "object"
              ? asText((rawTitle as Record<string, unknown>).en)
              : "";
        return { id: asText(collection.id), title };
      });
    },

    async submit(graph: ProcessGraph) {
      requireSession();
      rt.checkCancel();
      const title = graph.title ?? `cloud-wasm-gis ${Date.now()}`;
      const response = await call("/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The script hands in `{ process_graph, title? }`; the wire wants the
        // graph nested under `process`. Posting it flat is answered 400
        // `ProcessGraphMissing` by CDSE 1.2 (verified 2026-12-09), so the
        // wrapping is the bridge's job, not the script's.
        body: JSON.stringify({ title, process: { process_graph: graph.process_graph } }),
      });
      // openEO answers with the id in a header; some deployments also in the body.
      const body = (await response.json().catch(() => ({}))) as { id?: unknown; job_id?: unknown };
      const jobId =
        response.headers.get("OpenEO-Identifier") ?? (asText(body.job_id) || asText(body.id));
      if (jobId === "") {
        throw new CtxError("openEO created the job but returned no id", {
          code: "INTERNAL",
          hint: "no OpenEO-Identifier header and no id in the response body",
        });
      }
      // POST /jobs only *creates*; starting is a separate call (openEO 1.x).
      await call(`/jobs/${jobId}/results`, { method: "POST", headers: { Accept: "*/*" } });
      // A job outlives this page load (ADR-0015): the page keeps the id so a
      // reload can re-attach with ctx.openeo.job(id). The id is not a secret —
      // reading the job still needs the token — so it may cross the boundary.
      rt.log.info(`job ${jobId} created: ${title}`, {
        kind: "openeo-job",
        job: { id: jobId, title, submittedAt: new Date().toISOString() },
      });
      return handle(jobId);
    },

    job(id: string) {
      requireSession();
      const jobId = id.trim();
      if (jobId === "") {
        throw new CtxError("ctx.openeo.job needs a job id", {
          code: "INVALID_INPUT",
          hint: "pass the id returned by submit(), or one the Jobs panel remembered",
        });
      }
      return handle(jobId);
    },

    disconnect() {
      session = null;
    },
  };
}
