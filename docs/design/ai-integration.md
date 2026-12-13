# AI Integration — Agent Tools for the Page

| Item | Value |
| --- | --- |
| Document status | Design final (ready to enter implementation) |
| Positioning | Three WebMCP tools over the existing worker; no second runtime |
| Decided by | ADR-0017 (`docs/adr/0017-the-page-registers-webmcp-agent-tools.md`) |
| Depends on | `docs/ctx-api.md` (single API reference), `src/worker/useScriptWorker.ts`, `src/shell/run-rail` (design) |
| Generated | 2026-12-11 |

---

## 1. What this is, and what it is not

An agent that can drive the app — search STAC, run the kernel, render layers — by writing the same script a
student writes. The page advertises three functions through `document.modelContext`; the browser hands them to its
agent. Everything below that line is the code that already exists.

```
agent ──tool call──▶ page (execute) ──postMessage──▶ worker (Run) ──map/protocol──▶ page
                          ▲                                                 │
                          └──────────── result: logs, layers, items ◀───────┘
```

Not in scope: a Node MCP server, a headless kernel, per-member `ctx` tools, a chat box, prompt handling, an agent
UI. There is no new surface to look at — the Run appears in the console, exactly like a Run from the Run button.

## 2. The three tools

### 2.1 `run_script`

```jsonc
{
  "name": "run_script",
  "title": "Run a GIS script",
  "description": "Run a JavaScript script against the browser's GIS runtime. `ctx` is the only global (see get_ctx_api). Returns logs, the STAC items produced, the ids of layers added to the map, and descriptors of downloadable artifacts. Typical script: `const items = await ctx.stac.search({...}); const r = await ctx.run('ndvi', {input: items[0]}); await ctx.map.addLayer(r, {name: 'NDVI'});`",
  "inputSchema": {
    "type": "object",
    "properties": {
      "script": { "type": "string", "minLength": 1, "maxLength": 200000 },
      "filename": { "type": "string", "maxLength": 120 }
    },
    "required": ["script"]
  },
  "annotations": { "readOnlyHint": false, "untrustedContentHint": true }
}
```

Returns, as a plain object MCP will serialise as structured content:

```jsonc
{
  "runId": "0f3c…",            // the same id the console and Worker panel show
  "status": "ok",               // "ok" | "error" | "cancelled"
  "logs": ["…"],                // last 40 lines, the console's own tail
  "layerIds": ["ndvi-1"],       // what ctx.map.addLayer announced
  "stacItems": 12,              // what the Run's result field held
  "elapsedMs": 840,
  "artifacts": [                // issue #36; descriptors only, never bytes
    { "name": "ndvi-a1b2c3d4", "kind": "png", "mime": "image/png", "bytes": 1101005, "layerId": "…" }
  ],
  "error": "TypeError: …"       // present only when status !== "ok"
}
```

`filename` is display-only (the console's heading); it never reaches the filesystem.

### 2.2 `get_ctx_api`

```jsonc
{
  "name": "get_ctx_api",
  "title": "Read the ctx API reference",
  "description": "Return the reference for `ctx` (stac, raster, map, run, plugin, openeo). Pass `section` to get one part — `raster` covers window/load/open/readBand/stats/writeCOG.",
  "inputSchema": {
    "type": "object",
    "properties": { "section": { "enum": ["stac", "raster", "map", "run", "plugin", "openeo"] } }
  },
  "annotations": { "readOnlyHint": true }
}
```

Returns `{ "text": "…" }`. `section` slices at the matching `##` heading; no match returns the whole document
rather than an error — an agent that guesses wrong should still get the reference.

### 2.3 `get_artifact`

`get_artifact({ runId?, name, kind? })` returns one artifact's bytes as base64, with its name, MIME type and byte
count. Omitting `runId` means the most recent Run that registered at least one artifact — a Run with no artifacts
is skipped, so "latest" and "has something to fetch" never disagree. A layer's raster and its provenance Item can
share a `name`
(their filenames differ by extension); `kind` (`png`, `cog`, `stac-item`, `stac-items`) picks one, and without it
the raster wins. The cap is 4 MiB; above it the tool returns an error naming the actual size and pointing at the
page download, because a tool result is an answer, not a payload. Errors use the same shape as `run_script` —
`{ "status": "error", "error": "…" }` — never a bare `{ "error": "…" }`. The cap is injectable for tests
(`createAgentTools(bridge, { maxArtifactBytes })`), and the page reads a test-only `?maxArtifactBytes=` override
into `registerAgentTools(bridge, { maxArtifactBytes })` (ADR-0019 §5) so an e2e test can drive the real surface
without allocating 4 MiB.

**The body is `docs/ctx-api.md` imported with `?raw`.** There is no second copy of the API to keep in step: the
same file a human reads is the file the agent reads, and `ctx.d.ts` stays the editor's source of truth for types.
If that file grows past a comfortable tool result, the fix is a `##`-heading split, not a new document.

## 3. Implementation

### 3.1 Files

| Path | Role |
|---|---|
| `src/agent/tools.ts` | The three tool definitions and their `execute` bodies. No React, no DOM beyond `document`. |
| `src/agent/register.ts` | Feature detect, polyfill fallback, `registerTool` calls, `AbortController` kept for the page lifetime. |
| `src/App.tsx` | Builds the bridge and calls `registerAgentTools(bridge, { maxArtifactBytes })` once inside an effect. Fire-and-forget; failure is logged, never thrown. `main.tsx` is untouched: registration lives where the worker is. |
| `src/agent/relay-embed.html` | The relay `<script>` tag for a local copy of `index.html` (§6). Not shipped. |
| `src/agent/README.md` | The relay paragraph from §6, kept next to the code that makes it work. |

### 3.2 The call path

All three `execute` bodies need the worker. The page already owns exactly one (`useScriptWorker`), so `register.ts`
receives a small interface rather than the hook:

```ts
export interface AgentBridge {
  run(script: string, onLog: (line: string) => void, signal: AbortSignal): Promise<RunOutcome>;
  cancel(): void;
  getArtifact(query: ArtifactQuery): Artifact | undefined;
}
```

`getArtifact` reads the page's own `ArtifactRegistry`, so the tool and the download button see the same bytes.
`src/App.tsx` builds the bridge from the values it already holds (`runScript`, `logs`, `layers`, the registry) and
passes it to `registerAgentTools(bridge, options)` inside an effect. That keeps `src/agent/` testable without React
and keeps a single worker (ADR-0004).

### 3.3 Concurrency and cancellation

- **One Run at a time.** The worker is a single long-lived process; `run_script` while a human-run is in flight must
  not interleave. The bridge rejects with `"a run is already in progress"` (status `"error"`) rather than queueing —
  a queued tool call looks like a hang to a model.
- **Cancellation is the tool's `signal`.** WebMCP hands `execute` an `AbortSignal` per call; abort forwards to the
  worker's existing cancel path, the Run settles as `"cancelled"`, and the tool returns that status rather than
  throwing (a thrown error becomes the string `Tool execution failed`, which tells an agent nothing).
- **The polyfill path has no signal guarantee** beyond what it implements; cancellation is therefore best-effort
  there and the status string is what callers must rely on.

### 3.4 Registration lifecycle

`registerTool` has no counterpart: unregistering means aborting the `AbortSignal` passed at registration. All
three tools are registered once and live for the page's lifetime, so an `AbortController` created in `register.ts` and
aborted on `beforeunload` is the whole lifecycle. No per-run registration, ever.

## 4. Feature detection and the polyfill

```ts
const native = typeof document !== "undefined" && "modelContext" in document;
if (!native) await import("@w3c/webmcp-polyfill");
```

- Native first: ChatGPT Desktop, Chrome with the flag (or OT 149+), Edge OT 150+, Opera AI, Brave 1.102.2+.
- The polyfill supplies the API *only*; with no agent attached nothing calls the tools. Its value is (a) the tool
  surface is drivable in tests, (b) `embed.js` from the relay works without native support, (c) local demos do not
  depend on a flag.
- Secure context: `[Exposed=Window, SecureContext]` means `http://localhost` (dev) and `https://`
  (the Cloudflare site, ADR-0018) both qualify. `http://<lan-ip>:5173` does **not** — a demo on a projector from a LAN IP
  has no tools, and that is a README sentence, not a bug.

## 5. Security posture

The agent gains no capability a student does not already have. Concretely:

- **No filesystem, no network.** A script's only powers are `ctx` — the same object the editor injects. `fetch` inside
  the script is the worker's, unchanged. WebMCP's own guidance (`untrustedContentHint`) is honoured on `run_script`
  because its logs and errors are model-authored text flowing back into a model.
- **Same origin only.** `exposedTo` is left empty, which means same-origin registrations are exposed to the page's
  own tree and nothing else. No cross-origin opt-in.
- **The tool input is untrusted.** `script` is length-capped, and it lands in the same evaluator the editor feeds —
  which is already the documented sandbox boundary (ADR-0006), not a new one.
- **No ambient authority is exported.** `get_ctx_api` returns a checked-in document. No token, no backend URL, no
  cookie is reachable through any tool.
- **Output is capped** (40 log lines, `layerIds` truncated to 20) so a runaway script cannot turn into a 2 MB tool
  result.

## 6. The relay paragraph (README, and `src/agent/README.md`)

> **Driving this page from Claude Code, Codex CLI, Cursor or Windsurf.** Install
> `@mcp-b/webmcp-local-relay` and add `src/agent/relay-embed.html`'s script tag to a local copy of `index.html`; the
> relay bridges this page's tools over `127.0.0.1:9333` to your client's stdio. Keep it loopback-bound, pass
> `--widget-origin` with this app's origin, and remember that a public page opening a loopback socket may require
> the Local Network Access permission. Defaults to know: `allowedOrigins` is `*` (so name the origin), 60 s per
> request, and both sides must share a major version — the tag's `@N` has to match the relay you install.

We do not ship `embed.js`; the `?raw` note above and this paragraph are the entire integration.

## 7. Testing

| Level | Test |
|---|---|
| Unit (`happy-dom`) | Register all three tools against a stub `document.modelContext`; assert names, JSON schemas, annotation flags, and that a rejection from the bridge becomes `status: "error"` with the message in `error`, never a throw. |
| Unit | `get_ctx_api` returns the full document; `{section:"stac"}` returns a strict subset that starts at that heading; an unknown section returns the full text. |
| Unit | `get_artifact` returns base64 that decodes to the artifact bytes; the injected cap yields an error naming the real size and the page download. |
| E2E (Playwright) | On `npm run dev`, `page.evaluate` → `document.modelContext.getTools()` lists exactly `run_script`, `get_ctx_api` and `get_artifact`; `executeTool(run_script, {script: "<search>"})` resolves with `status:"ok"`, non-empty `layerIds` and artifact descriptors; a deliberately broken script resolves `status:"error"` and the console shows the same text. This runs on stable Chrome — no agent, no flag. |
| E2E | Concurrent: start a Run from the Run button, immediately `executeTool(run_script)`, assert `status:"error"` and the message about a run in progress; the human Run still completes. |
| E2E (standard MCP) | `tests/mcp.spec.ts`: an `@modelcontextprotocol/sdk` client spawns `webmcp-local-relay` over stdio, the page loads the package's own `dist/browser/embed.js`, and `tools/list` contains all three names. A real `run_script` call then lands an NDVI layer, and `get_artifact` returns its PNG. This is the wire Claude Code, Cursor and Windsurf speak — not the page's `document.modelContext`, and not a manual step. |
| Manual | ChatGPT Desktop against `http://localhost:5173` (site tools): ask for an NDVI layer, confirm the layer, the console lines and the Worker panel agree. |

The Playwright layer is why the polyfill is a dependency and not an afterthought: without it, none of this is
testable in CI.

## 8. Milestones

| # | Slice | Done when |
|---|---|---|
| 1 | `src/agent/tools.ts` + registration behind a flag-less feature detect | `getTools()` lists all three tools in dev |
| 2 | Bridge + worker plumbing, cancellation, single-run guard | `executeTool` drives a real search → NDVI → layer |
| 3 | Polyfill + unit tests | `npm test` covers §7 rows 1–3 |
| 4 | E2E rows 4–5 | CI green on stable Chrome |
| 5 | Docs: ADR-0017, this file, glossary, README §6 | A reader can go from "no agent" to "NDVI on screen" without asking |

## 9. Open (deliberately deferred)

- **`validate_script`** — a static check (parse, forbidden identifiers, `ctx` member existence) that returns
  diagnostics without executing. It is the fallback shape if a transport ever disappears, and a good fourth tool if
  agents keep writing scripts that fail twice for the same reason.
- **Typed per-member tools** — rejected in ADR-0017 as the default, not forever. Revisit only with evidence that
  scripts are the wrong medium for a specific task, e.g. a raster query an agent makes ten times per session.
- **`ontoolactivated` / `ontoolcancel`** — no UI consumes them yet. When the Run rail grows a provenance tag
  (`run-rail` design §4), `ontoolactivated` is the honest hook for "an agent started this".
