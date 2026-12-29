# Long investigations: write it down, then hand off

A debugging session that shipped two wrong fixes before the real cause lost
its diagnosis to context compaction: 1272 messages, 48 compressions, 39
decompressions, and the findings lived only in the compaction ledger. Keep
the diagnosis in the repo, where the next agent reads it directly.

- **After the first failed fix attempt**, write what you have to
  `research/<topic>.md` — the symptom, each hypothesis and what ruled it out,
  the exact probes and their outputs, the open question. Then continue from
  that file instead of from conversation history.
- **Hand off to a fresh thread** once the notes are complete: the new agent
  starts with the file, not the transcript. Do not keep compressing a
  diagnosis that already spans more than one fix attempt.
- **Probes go in `.scratch/`** (gitignored). Name them freely there; never
  leave `.probe*.tmp.mjs` or `.diag-*.tmp.mjs` untracked in the repo root.
- **Verify rendering, not mount state.** A layer row, a canvas count and a
  clean console all passed while the layer drew black or nothing; screenshot
  the map and assert the footprint has pixels (`tests/helpers/render.ts`).
- **Run `npm run test:e2e` against the preview build** — `vp preview` is the
  default in `playwright.config.ts`; `PLAYWRIGHT_DEV=1` opts into `vp dev`,
  which has no CSP.
