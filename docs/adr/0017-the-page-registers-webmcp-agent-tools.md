# The page registers WebMCP agent tools; the script stays the artifact

Status: **Accepted.** (2026-12-11)

Amended by ADR-0019 (2026-12-13): the fixed list is now **three** tools — `run_script`, `get_ctx_api` and
`get_artifact`. The reasoning below is unchanged; only the count and that one addition moved.

An agent — ChatGPT Desktop today, a CLI MCP client through a local relay tomorrow — should be able to drive this
app. The question was never *whether* agents get access; it was **what they get access to**. Three shapes were on
the table:

1. **A Node MCP host** that embeds the same `geolibre-wasm` kernel and reimplements `ctx` headlessly. Rejected.
2. **A knowledge pack only** — `docs/ctx-api.md` plus a script validator, no execution. Rejected as the ceiling,
   kept as the floor.
3. **WebMCP: the page registers a small number of tools, the browser hands them to the agent.** Accepted.

## Why (3) beats (1)

The Node host looked equivalent and is not. Every problem it creates has the same root: **it is a second process
pretending to be the page.**

| Concern | Node MCP host | WebMCP page tools |
|---|---|---|
| `ctx.map.addLayer` | posts `addLayer`, waits for `layerAdded`, and there is no page to answer — so it must fake the ack or hang | the page *is* the acker (`src/worker/script-worker.ts`'s `layerAcks`); the real promise resolves |
| Startup | 29.3 MiB kernel compiled in a second V8 — ~20 s of `tsc`-independent wait before the first tool call | the worker is already warm from the app's own boot |
| `ctx` implementation | a second implementation of `dom.ts`'s `parseXml` and everything above it, drifting from `ctx.d.ts` | one implementation, the one the editor runs |
| Threat model | new: an MCP server holding the user's filesystem-adjacent process | unchanged: a **Run** is still one execution of a script in the worker, inside the sandbox boundary of ADR-0006 |
| Teaching artifact | agent tools *replace* the script | the script **is** what the agent writes and runs; the human reads the same thing |

The last row is the decisive one. This repo's thesis is that a readable script is the deliverable. An agent surface
that produces typed calls instead of a script deletes the only thing worth looking at.

## Decision

1. **The page registers exactly three agent tools**, in `src/agent/tools.ts`, mounted once from `src/main.tsx`:
   - `run_script({ script, filename? })` — posts the source to the existing worker, awaits the result, returns
     `{ runId, status, logs, layerIds, stacItems, elapsedMs, artifacts, error? }`. It is the same call the Run button
     makes; it is not a second execution path.
   - `get_ctx_api({ section? })` — returns `docs/ctx-api.md` (imported as `?raw`), optionally sliced at a `##`
     heading. The API reference therefore has exactly one source and cannot drift.
   - `get_artifact({ runId?, name, kind? })` — returns one artifact's bytes as base64, capped at 4 MiB (issue #36,
     ADR-0019). `kind` disambiguates a layer's raster from its same-named provenance Item. Larger artifacts are
     downloaded from the page, because a tool result is an answer, not a payload.
   No per-member `ctx` tools (`stac_search`, `raster_stats`, …). `ctx` is already a documented object; wrapping each
   member in a JSON schema would re-describe `docs/ctx-api.md` in a worse language, grow with every `ctx` change, and
   move the artifact from the script to the call sequence. If a typed subset is ever wanted, it is additive.
2. **The page tools are the only agent transport.** No Node MCP host, no headless kernel, no `ctx` reimplementation.
   CLI agents (Claude Code, Codex CLI, Cursor, Windsurf) reach the same page through the documented
   `@mcp-b/webmcp-local-relay` bridge; that is a README paragraph and a user-installed package, not our code.
3. **`@w3c/webmcp-polyfill` (0.2.2) is a normal `dependency`**, imported when `document.modelContext` is absent.
   The polyfill gives the API, never an agent: it makes the tools *drivable by tests* and *reachable by the relay's
   `embed.js`* on browsers with no native support. (ADR-0012 stands: bundle cost is measured by `npm run budget`,
   not gated by a new threshold.)
4. **The fallback is unchanged.** For a browser with no native WebMCP and no experiment flag, the Explorer plus the
   copy-a-script path *is* the product. No new UI, no new panel, no "connect your agent" wizard. Agent-triggered
   Runs show up in the existing console, tagged with their initiator — which is why the console has to become
   readable (see `docs/design/run-rail.md`).

## Alternatives and why not

- **Native-only, no polyfill** — cheaper, but then the whole surface is untestable in CI and unusable on Chrome
  stable without visitors flipping `about:flags#enable-webmcp-testing`. Rejected for a teaching demo whose first
  contact is usually a stable Chrome.
- **`@mcp-b/global` (7.0.0) instead of the W3C polyfill** — it wraps the same API and adds MCP-B's extensions
  (prompts, resources, sampling). We have no prompts and no resources; the extra surface is a spec we would then
  owe compatibility to.
- **Per-member `ctx` tools** — see 1. Also note the annotations that make them safe (`readOnlyHint`) are the ones we
  would then have to get right five times instead of twice.
- **Ship `embed.js` from a CDN into the page** — the first script in the page not pinned at build time. The repo
  vendors wasm (`scripts/vendor-wasm.mjs`, `public/vendor/`) precisely to avoid that; a relay script is a bigger
  trust ask than a wasm module with a hash in the lockfile.

## Consequences

- The spec is a **W3C Community Group Draft of 10 December 2026** — not standards-track, and it already moved once
  (`navigator.modelContext` → `document.modelContext` in May 2026). Containment is the commitment: a fixed tool
  list, one
  module, `webmcp-types` for the declarations, and everything else behind `"modelContext" in document`. A spec
  change should cost an afternoon, never a rewrite.
- **Registration has no `unregisterTool`** — unregistering is `AbortSignal`-only. Because registrations live for the
  page's lifetime here, that is fine; it must stay fine (no per-run registration).
- **Two senses of "tool" now share one page.** `GLOSSARY.md` keeps **Tool** for the kernel's WASI modules and adds
  **Agent tool** for the registered JS functions; unqualified "tool" always means the kernel's.
- **`untrustedContentHint: true` on `run_script` results.** A script is model-authored; its logs and errors are
  therefore untrusted content flowing back into the agent. The annotation is not decoration — it is the prompt
  injection boundary. `get_ctx_api` is `readOnlyHint: true`; `get_artifact` is `readOnlyHint: true` with the same
  `untrustedContentHint`, because a downloaded Item and its properties are untrusted content too.
- **Support matrix is stated, not implied**: ChatGPT Desktop — yes ("site tools"); Chrome — Origin Trial 149 and
  `about:flags#enable-webmcp-testing` for local development; Edge — Origin Trial 150; Opera AI, Brave 1.102.2 —
  yes; Firefox and Safari — positions filed, nothing shipped. A student on Chrome stable sees none of this, which is
  exactly why (4) exists.
- **The relay is a security paragraph we must write once**: it binds `127.0.0.1:9333`, `allowedOrigins` defaults to
  `*`, `--widget-origin` restricts host origins, and a public page opening a loopback socket may need the Local
  Network Access permission. Our README will say: run it locally, name the origin, do not expose the port.
- If ChatGPT Desktop changes its mind about "site tools", the fallback is (2) — a knowledge pack plus
  `validate_script` — and the tools above are the exact API a validator would have to mirror.
