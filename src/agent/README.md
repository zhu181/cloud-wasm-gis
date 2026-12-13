# Agent tools

Three WebMCP tools — `run_script`, `get_ctx_api` and `get_artifact` — so a browser agent can drive
the same chain the Run button drives. A tool call is a Run in the one worker: no second runtime, no
second API
([ADR-0017](../../docs/adr/0017-the-page-registers-webmcp-agent-tools.md),
[design](../../docs/design/ai-integration.md)).

- `tools.ts` — the definitions and their `execute` bodies. No React; the worker arrives as an
  `AgentBridge`. Outputs are capped (40 log lines, 20 layer ids, 4 MiB per artifact) and a failure
  is `status: "error"`, never a rejection. `get_artifact` returns base64 because MCP tool results are
  text; above the cap it names the size and points at the page download.
- `register.ts` — feature detect, polyfill fallback in a secure context only, one
  `AbortController` for the page lifetime.
- Registration itself lives in `src/App.tsx`'s effect, because that is where the bridge and the
  worker already are.

## Driving this page from Claude Code, Codex CLI, Cursor or Windsurf

> Install `@mcp-b/webmcp-local-relay` and add `relay-embed.html`'s script tag to a local copy of
> `index.html`; the relay bridges this page's tools over `127.0.0.1:9333` to your client's
> stdio. Keep it loopback-bound, pass `--widget-origin` with this app's origin, and remember that a
> public page opening a loopback socket may require the Local Network Access permission. Defaults to
> know: `allowedOrigins` is `*` (so name the origin), 60 s per request, and both sides must share a
> major version.

We do not ship `embed.js`; that snippet and this paragraph are the entire integration.

`tests/mcp.spec.ts` is this paragraph, executable: it starts the relay on stdio with an
`@modelcontextprotocol/sdk` client, serves the installed package's `embed.js`/`widget.html` from the page's own
origin, and calls `run_script` until an NDVI layer is on the map.
