# Transitive security fixes are pinned with `overrides`

Status: **Accepted.**

Dependabot opened four advisories against this lockfile in one week (2026-12-10):

| package | advisory | vulnerable | patched | reachable here? |
|---|---|---|---|---|
| `dompurify` ×2 | SAFE_FOR_TEMPLATES bypass through re-parsed output | `< 3.5.0` | `3.5.0` | via `monaco-editor@0.58.0`, which asks for `^3.4` |
| `fflate` | infinite loop in `unzipSync` on malformed ZIP64 | `>= 0.7.0, < 0.7.5` | `0.7.5` | via `@loaders.gl/compression` |
| `image-size` | infinite loop in the ICNS parser | `>= 0.6.3, <= 2.0.2` | `2.0.3` | via `texture-compressor@1.0.2` (an **optional peer** of `@loaders.gl/textures`) |

None of them is a direct dependency, and only one upgrade path exists that a PR can take: the parents are
behind. `monaco-editor` is pinned to the version we test against; `@loaders.gl/compression` accepts the fixed
`fflate` under its own `^0.7.4` range only at `0.7.5`; and `texture-compressor@1.0.2` — the last release — asks
for `image-size@^0.7.4`, which Dependabot cannot move across a major. Its updater job failed on exactly that
(run 48560417315: *"image-size can't be automatically updated to a non-vulnerable version"*), so the alerts
would have sat open with no PR.

**Decision**

`package.json` gains three `overrides` alongside the existing `vite` one:

```json
"dompurify": "^3.5.1",
"fflate": "^0.8.4",
"image-size": "^2.3.0"
```

`dompurify` and `fflate` are the safe kind of override: same major as the parent expects
(`monaco-editor`'s `^3.4` allows 3.5; `unzipSync`'s signature did not change between 0.7 and 0.8, and the
`@loaders.gl/compression` code paths this app exercises — the COG/deck.gl raster pipeline — are covered by
`tests/cog-layer.spec.ts`). `image-size` is the risky kind, taken deliberately and recorded here:

- Its only consumer, `texture-compressor`, calls `image-size.default(filepath)` — a **path**. `image-size@2`
  takes bytes: that call now throws `First argument to DataView constructor must be an ArrayBuffer`
  (reproduced 2026-12-10 against the real package). So the override **breaks** `texture-compressor`'s CLI.
- That CLI is not on any path this app takes. `@loaders.gl/textures` treats `texture-compressor` as an
  *optional peer* and only ever shells out to it (`npx --no -- texture-compressor …`) from
  `encodeImageURLToCompressedTextureURL`, a Node-only writer for `.ktx` output. Nothing in `src/` imports it,
  the browser bundle never calls it, and the app's textures come from deck.gl's own paths.
- Leaving it unpatched was the alternative, and 2.0.2 is one line from an infinite loop on attacker-shaped
  input. Preferring "an unused Node CLI throws loudly" over "the lockfile keeps a DoS" is the trade this ADR
  records.

**Consequences**

- `npm run audit` reports **0 vulnerabilities**. The script names `registry.npmjs.org` explicitly because
  the machine-level npmmirror mirror answers `NOT_IMPLEMENTED` for the audit endpoint; CI's runner uses npmjs
  anyway, so the step and the script are the same check., so Dependabot's alerts close and its updater stops failing on an unfixable major.
- `pages.yml` gains a **Dependency audit** step (`npm audit --audit-level=high --omit=dev`) before the build:
  shipping dependencies must be clean, dev-only noise stays out of the gate.
- `.github/dependabot.yml` moves the repo off Dependabot's defaults: weekly, grouped, with majors of the
  pinned geospatial stack (`@deck.gl/*`, `@loaders.gl/*`, `maplibre-gl`, `monaco-editor`, `@developmentseed/*`)
  held back until a human schedules the upgrade — those are exactly the packages whose transitive pins this
  ADR had to work around.
- If the compressed-texture writer is ever used from Node, the `image-size` override is the first thing to
  remove (or `texture-compressor` needs a fork that calls `imageSize(bytes)`); the failure mode is a loud
  `TypeError`, not a silent wrong answer.
- Overrides rot: each entry is a promise that the parent's next release no longer needs it. The audit step
  plus this table is where that gets re-checked, not a memory.
