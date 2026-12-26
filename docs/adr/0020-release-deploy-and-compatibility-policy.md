# Release, deployment and compatibility policy for v1

Status: **Accepted.** (2026-12-25). Issue #84.

This records the policy v1 ships under. Everything here is a commitment a user can rely on, or a
gate CI enforces — not an aspiration.

## Decision

### Topology

- **One origin.** The page, its assets and `/api/*` are served by one Cloudflare Workers static-assets
  deployment ([ADR-0018](0018-one-origin-on-cloudflare-workers.md)); the optional thin backend is a
  separate Worker reached only through the site Worker's `BACKEND` service binding.
- **A preview deployment per pull request.** The `preview` job in `.github/workflows/deploy.yml`
  builds the PR's commit and publishes it under a per-PR hostname, so a reviewer clicks the artifact
  rather than a laptop screenshot. It runs `wrangler preview` against the *real* Worker
  (`cloud-wasm-gis`), which creates a preview deployment of that Worker under
  `https://<preview-name>-cloud-wasm-gis.<subdomain>.workers.dev` — a different origin from the custom
  domain, so the public site is still only ever written by a push to main. The production `deploy`
  job carries `if: github.event_name != 'pull_request'`. Previews inherit the Worker's assets,
  `BACKEND` service binding and rate limiter; they do **not** inherit the custom-domain route, so a
  preview is never reachable at the public hostname. They also share the production rate-limit
  namespace (there is no separate namespace for previews), so a runaway PR is bounded by the same
  600/min as the public site. **One-time setup:** the Worker's Preview URLs setting
  (Subdomain section, the `previews_enabled` flag) is still off remotely, and wrangler only
  flips it as part of `wrangler deploy` — which from this branch would publish the PR's code
  to production, so it must be enabled once in the dashboard: Workers → `cloud-wasm-gis` →
  Settings → Subdomain → Preview URLs. Until then `wrangler preview` creates the deployment
  but it has no active URL, and the workflow's hostname grep fails with a hint pointing here
  (`tests/deploy.test.ts` pins the job shape).
- **Rollback is redeployment, not surgery.** Every build is immutable and identified by its commit.
  Rolling back means re-running `deploy.yml` on the previous commit; there is no in-place edit of a
  live deployment, and no database to un-migrate.

### Versioning

- **The app is semver.** `package.json`'s `version` is the release. v1 is `1.0.0`; a change that
  removes a `ctx` surface, a Tool id, or a plugin ABI is a major bump (i.e. v2), and a change that adds
  one is a minor bump.
- **The project file is `schemaVersion`, an integer, forward-migration only.** A file written by an
  older build is migrated on read where a migration exists; a file written by a *newer* build opens
  **read-only** with a warning (below), because this build cannot know what its fields meant. There is
  no backward migration: a newer build's file is not rewritten to look like an older one.

### Compatibility commitments inside v1

Within v1, and only within v1:

- **Typed `ctx` is additive-only.** A `ctx` member present in v1 keeps its name and its meaning.
  New members may appear; existing ones are not removed and not re-typed incompatibly. `ctx.v` stays
  `1`.
- **The plugin WASI ABI is frozen.** A module built against the v1 contract — `argv = ["plugin", tool,
  ...args]`, `PLUGIN_TOOL`, the `/work` preopen at `fds[3]`, `wasi_snapshot_preview1` — keeps working
  for the life of v1. That is what makes `examples/plugin-template/` a promise and not a suggestion.
- **Agent tool names are stable.** The tools the page registers ([ADR-0017](0017-the-page-registers-webmcp-agent-tools.md))
  keep their names and argument shapes; `get_ctx_api` keeps serving the doc.

Anything outside those three surfaces — internal modules, CSS classes, `data-testid`s — may change in
any release. The three surfaces are what scripts, plugins and agents depend on; the rest is ours.

### Deprecation

One minor cycle of notice, for anything that is not a bug fix:

1. The release notes (`.github` release body, generated from `CHANGELOG.md`) name the removal and the
   release it lands in.
2. The build that deprecates it logs one `console.warn` at the point of use, once per page load.

Then it is removed in the next minor. A security fix may skip the cycle, and says so in the notes.

### The pre-deploy gate

`deploy.yml` runs, in order, before anything reaches the public origin:

| step | what it proves |
| --- | --- |
| `npm audit --audit-level=high --omit=dev` | shipping dependencies are clean (ADR-0016) |
| `npm run check` | format, lint, types (ADR-0008) |
| `npm run check:docs` | `docs/ctx-api.md` ↔ `src/editor/ctx.d.ts` agree (#83) |
| `npm test` | the unit suite |
| `npm run build` | the artifact that ships |
| **full Playwright matrix** | every journey spec, against `vp preview` — the built artifact, not the dev server |
| **budget** | the §2 click→layer measurement against its committed baseline (#70, ADR-0012) |
| **security headers** | the served response carries the CSP and the rest of `server/security.ts` |

A red gate means nothing is deployed. There is no "deploy anyway": the deploy step is what the gate
protects.

## Consequences

- **The read-only open (#84)** is the one compatibility behaviour a user meets directly: importing a
  file from a newer build shows the script and the layers, turns autosave off, and says so in the
  Project panel. Export then writes a v1-shaped copy. The alternative — refusing the file — throws
  away a project the user can still read, and the alternative — silently saving it — is how a project
  loses the fields a newer build wrote. `src/project/schema.ts` `projectCompatibilityError` is the
  single place that decides this; `tests/project.test.ts` and `tests/project.spec.ts` pin both halves.
- **Preview deployments are per PR**, so a reviewer can check the interaction, not the diff. They are
  torn down with the PR.
- **A major version is a real event.** Because `ctx`, the plugin ABI and the agent tools are frozen
  for v1's life, shipping v2 means supporting both for one cycle or announcing a break; the policy
  above makes that a deliberate release, never an accident.
