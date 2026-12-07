# Vite+ (`vp`) is the project toolchain

The project standardises on Vite+ rather than assembling Vite + a package manager + Vitest + a linter + a formatter, because the prototype already carries enough moving parts (WASM, a worker, Monaco, Playwright) without a hand-maintained script menu. One CLI owns scaffolding (`vp create`), Node/package-manager pinning (`vp env pin`), dev/build/preview, Vitest (`vp test`), and format/lint/types (`vp check`).

**Considered options**

- **Plain Vite + pnpm + Vitest + oxlint/oxfmt**: every piece is swappable independently, but the repo owns the wiring and the drift.
- **Vite + pnpm only, no unified check/test**: fewer opinions, more per-contributor variance.

**Consequences**

Vite+ is the entry point for every workflow in `AGENTS.md`; a script that calls `vite`, `vitest`, or `eslint` directly is a bug. Playwright is the one tool outside the core set and is invoked through the toolchain (`vp exec`). Upgrading Vite+ is a single bump and can move Vite, Vitest, and the linters at once, so it is done as its own change.
