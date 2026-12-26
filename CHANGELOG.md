# Changelog

Every release names its removals here before they land (ADR-0020, #84): one minor cycle of notice —
this file plus one `console.warn` at the point of use. The version here is the app's semver
(`package.json`); the project file's `schemaVersion` is a separate integer and only ever moves
forward.

## 1.0.0 — v1

The first release with a compatibility promise attached (ADR-0020): typed `ctx` is additive-only,
the plugin WASI ABI is frozen, and the Agent tool names are stable for the life of v1.

### Added

- **Projects** (#78, #79): one project per origin in IndexedDB, autosaved 2 s after the last edit and
  on `visibilitychange`. Export and import a `.cwgp` zip (`manifest.json` + layer bytes) with a
  `schemaVersion`. A one-time prompt migrates the old `localStorage` autosave and deletes the key.
  Reopening restores the script, AOI and view exactly; layers come back as descriptors and are
  re-fetched or re-derived on demand; the UI says **restored** / **re-derived on demand** /
  **gone (evicted)** per element.
- **Examples** (#83): four runnable projects in the Examples panel — the star chain, kernel raster
  math, a CDSE batch job, and your own plugin. Each ships as a real `.cwgp` and is executed by CI, so
  an example cannot rot silently.
- **Typed raster** (#75): `ctx.raster` reads COG windows with `fetchWindow`, `readWindow`,
  `writeCOG`, `preview`, and `release`, all cancellable and all range-requested.
- **Tool passthrough** (#76, #77): every catalogue tool is reachable through a strict manifest-validated
  adapter with declared capabilities and provenance; `get_ctx_api` and the editor's completions are
  generated from the same manifests.
- **Catalogue** (#73, #74): server-side search with paging, sort and provider filters, reachable from
  the Explorer's search controls.
- **Jobs panel** (#80): openEO jobs are listed with their status, re-polled on open and downloadable
  after re-auth.
- **Error recovery** (#71): a Cancel that rejects pending acks, idle-worker respawn, OOM detection
  with a named error, and a Cancel control in the Run bar.
- **Budgets** (#70): `npm run budget` measures the §2 click→layer path, splits it into network and
  page time, and fails a >20 % regression against `budget/baseline.json`.
- **Hardening** (#72): a Content-Security-Policy written against what the page actually does, plus
  `nosniff`, `no-referrer`, a `Permissions-Policy`, and an allowlisted same-origin API proxy.
- **Plugin authoring** (#81): `docs/plugin-authoring.md` and a buildable `examples/plugin-template/`
  whose committed module is tested, so the contract is demonstrated, not just described.

### Changed

- A `.cwgp` file from a **newer** build now opens read-only with a warning instead of being refused
  (#84). Autosave is off while it is open; Export writes a v1-shaped copy. This is the forward-migration
  rule: files only ever move forward.
- `package.json` moves from `0.0.0` to `1.0.0`, and the app reports its version in the About line.

### Deprecated

Nothing. Deprecations are listed here one minor cycle before they are removed.
