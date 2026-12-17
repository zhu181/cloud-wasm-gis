# Explorer UI Improvement — The Run Rail

| Item | Value |
| --- | --- |
| Document status | Design final (ready to enter implementation) |
| Positioning | Make what the app *does* readable; do not reskin it |
| Guidance | `ui-ux-pro-max`: product = *GIS / Web Map Dashboard* (Data-Dense Dashboard + Minimalism & Swiss; **Map-First + Layer Panel + Linked List**; muted basemap + **one** UI accent + colourblind-safe ramps) and *Developer Tool / IDE* (Real-Time Monitor + **Terminal**) |
| Existing constraints | ADR-0001/0013 (MapLibre basemap), ADR-0012 (budget measured, not gated), ADR-0017 (agent tools use this surface) |
| Generated | 2026-12-11 |

---

## 1. The problem, stated with evidence

The page's whole claim is "watch a GIS analysis run in your browser". The output of that analysis is an
11px grey `<details>` at the bottom of a scrolling column, collapsed by default, and absent until the first log
line arrives:

```tsx
// src/App.tsx — inside .left-scroll, after eight sibling panels
{logs.length > 0 ? (
  <details className="panel console" data-testid="console">
    <summary>Console ({logs.length})</summary>
    <pre>{logs.slice(-40).join("\n")}</pre>
  </details>
) : null}
```

```css
/* src/index.css */
.console pre { font-size: 0.6875rem; color: var(--muted); max-height: 12rem; }
```

Four separate failures, each checkable against the guidance above:

| # | Failure | Evidence | Rule broken |
|---|---|---|---|
| 1 | The output lives **inside** `.left-scroll`, below Explorer, Jobs, Worker, STAC results, Layers, Plugins, Login — so the first run pushes it below the fold | `src/App.tsx` `.left-scroll` structure | *Real-Time Monitor + Terminal*: the terminal is the instrument, not a footnote |
| 2 | It is collapsed to `Console (12)` and renders nothing before a run | `<details>` + `logs.length > 0` | *Submit Feedback*: loading → success/error must be visible |
| 3 | 11px muted mono for the only diagnostic text on the page | `.console pre { font-size: 0.6875rem }` | Typography floor: **no body text below 12px** |
| 4 | Every panel's count badge and every status word render at 11px too | `.panel-count`, `.badge` | same floor |

Contrast was **measured, not assumed** — the existing palette passes: `--text`/`--bg` **16.1:1**, `--text`/`--border`
**10.2:1**, `--muted`/`--bg` **6.2:1**, `--muted`/`--panel` **5.6:1**. The failing axis is size, not colour.

`src/shell/WorkerStatus.tsx:5-6` already names the symptom this design fixes: *"a 164 s openEO job used to look
exactly like a hang"*. A panel that has to exist because the primary surface is unreadable is the finding.

Secondary, same theme:

- **Seven raw hexes** outside the token block (`#0f141a`, `#16243a`, `#1f6feb`, `#2f81f7`, `#ff7b72`, `#7ee787`,
  `#fff`) — tokens exist (`:root`) and components bypass them, so nothing can be retuned in one place.
- **No `@media` query in the entire stylesheet.** At 768px the left column keeps `minmax(22rem, 34%)` and the map
  gets ~400px; at 375px the grid overflows horizontally.
## 2. The design: promote the console to a Run rail

Fixed order in the left column, top to bottom — the editor, the action, the result, then everything browsable:

```
┌─────────────────────────────── left ──────────────────────────────┐
│  CodeEditor                                     (fixed height)   │
│  ───────────────────────────────────────────────────────────────  │
│  RunBar   [Run script ⌘⏎]  [openEO sample]      status: Idle      │  ← live status, one region
│  ───────────────────────────────────────────────────────────────  │
│  RunRail  role=log  ── scrolls, auto-stick to bottom ──           │  ← last 200 lines, 12px mono
│           10:31:04  searching stac  sentinel-2-l2a                │
│           10:31:06  12 items, cloud ≤ 20%                         │
│           10:31:11  ndvi ok → layer "NDVI" (840 ms)               │
│  ───────────────────────────────────────────────────────────────  │
│  .left-scroll   Explorer · Jobs · Worker · STAC · Layers · …      │  ← scrolls, unchanged
└───────────────────────────────────────────────────────────────────┘
```

`src/App.tsx`'s Run button, its `run-error` alert, the sample button and the console move into two new components
(`src/shell/RunBar.tsx`, `src/shell/RunRail.tsx`). Nothing else moves; `data-testid="console"` stays on the rail so
existing tests keep passing.

### 2.1 The rail

- `<section aria-label="Run output">` + `role="log"`, `aria-live="off"` on the line list (the status node, not each
  line, is what gets announced — forty live regions is the classic mistake this avoids).
- 12px `/1.5` mono, `--text` for the newest line, `--muted` for history, **tabular numbers**. No webfont: the
  existing `ui-monospace, Consolas` stack is kept — this repo pins and vendors everything, and a CDN font would be
  the first unpinned asset in the page.
- Height `clamp(6rem, 18vh, 12rem)`, resizable by the existing `Splitter` pattern (reuse, do not invent).
- Auto-scroll only while the user is at the bottom (sticky-scroll): scrolling up pins the view; a "jump to latest"
  affordance appears instead of yanking the user back.
- Empty state: one muted line — *"Run a script to see its output here."* (A surface that explains itself beats one
  that disappears.)
- `Clear` and `Copy` are icon buttons with `aria-label` and a visible focus ring; 44×44 hit area on touch.

### 2.2 The bar: one live status, announced

The only `role="status" aria-atomic="true"` node in the app, carrying a **sentence**, never a bare number:

| Phase | Text |
|---|---|
| idle | `Idle — nothing has run yet` |
| running | `Running — 3.2 s` — the **visible** text ticks at 500 ms; the **announced** text is `Running…` |
| ok | `Done in 8.4 s — 12 scenes, 1 layer` |
| error | `Failed after 2.1 s`; the message itself lives in the `role="alert"` beside it |
| cancelled | `Cancelled after 6.0 s` |

That is the *Contextual Live Badge Updates* rule applied to the one place it matters: a screen-reader user learns
the Run finished without focus moving, and learns *what* finished — not "12".

**As built, and where it differs.** Both texts come from one pure function, `runStatusText()` in
`src/shell/run-status.ts` (`tests/run-status.test.ts`), fed two snapshots: the visible one carries the tick, the
announced one passes `elapsedMs: null`. That is why the 5 s throttle above is not in the code — the announced
string contains no clock, so it changes only on a phase change. The error text stays in the alert rather than
being repeated inside the status sentence, because `role="alert"` already interrupts; repeating it would
announce the same failure twice.

The message text sits in a single `<pre>` inside the panel, not per-line `<li>`s and not `role="log"`. Two
reasons: a reader of 200 progress lines is worse off than a reader of none (the *status* is what needs announcing,
not the log), and `tests/*.spec.ts` read the rail through `locator("pre").innerText()` — keeping that contract
means the migration did not silently break five e2e flows.

### 2.3 Typography and tokens

- Floor of **12px** for all text (console, badges, counts, row meta). Two places move: `.console pre` and
  `.panel-count` / `.badge`.
- `.panel-count` becomes `--text` on `--border` (**10.2:1**) instead of muted-on-border (3.9:1).
- `.panel-count` needs no colour change: it already inherits `--text` on `--border` (10.2:1). Its sibling
  failure was size, and that is what moves.
- Seven raw hexes become tokens, so a retune is one block (and `#fff` becomes `--on-primary`, because a primary
  button's label is a pair, not a constant):

```css
--surface-sunken: #0f141a;   /* row, input, select backgrounds */
--surface-selected: #16243a; /* selected row, segmented toggle */
--primary: #1f6feb;
--primary-border: #2f81f7;
--danger: #ff7b72;
--ok: #7ee787;
```

One accent (`#58a6ff` for focus and selection borders), exactly as the GIS product profile prescribes: **muted
basemap, one UI accent, colourblind-safe ramps**. Status is never colour alone — every badge keeps its word
(`local` / `stac`), and layers get a swatch **plus** their name.

### 2.4 Responsive: the missing breakpoint

The app is a desktop tool, but "open it on a tablet and show someone" is how it gets demonstrated. Two rules:

```css
@media (max-width: 900px) {
  .workspace { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) 60vh; }
  .splitter-vertical { display: none; }
  .editor { height: 16rem; }
}
```

Editor and rail stack above the panels; the map takes the bottom 60vh; the vertical splitter has nothing left to
resize and is hidden (its `aria-label` and keyboard support stay for wide screens).

### 2.5 One small correction in the same pass

- **Explorer errors go next to the field that owns them.** Today one `<p role="alert">` sits below the whole form
  (`src/shell/Explorer.tsx`), so "The start date is after the end date" is not adjacent to either date input. Add
  `aria-describedby` on the offending input, keep the form-level alert for the AOI case, and focus the first invalid
  field on submit. Silent clamping (`numberIn`) also gets fixed: write the clamped value back so the user sees
  `Cloud ≤ %` become `100`, not a different search than the one they typed.

## 3. Why not a reskin

The design-system search returned a *Dark Mode (OLED)* style with a slate palette (`#0F172A`, green CTA). Adopting
it would (a) break ADR-0013's muted-basemap premise — our accent sits *under* the map, not beside it, and (b) churn
542 lines of CSS for zero information gain. The verified product fit — data-dense, map-first, one accent, terminal
as instrument — is what this document implements. What the palette search *did* contribute is the discipline:
12px floor, 4.5:1 measured rather than assumed, one accent, colour never alone.

## 4. Provenance (the seam with ADR-0017)

ADR-0017 forbids a new panel, and agent-triggered Runs must still be visible. The rail carries a one-word tag on
the run's first line — `you` or `agent` — written by whatever started the Run (`run-rail`'s `origin` prop). That is
a tag on an existing surface, not a surface: no toggle, no badge in the header, no "AI" chrome.

## 5. Pre-delivery checklist (from the guidance's canonical list, web-adapted)

- [x] Text ≥12px everywhere; contrast measured rather than assumed (baseline above: 16.1 / 10.2 / 6.2 / 5.6), and
      `tests/design-tokens.test.ts` fails the build if a literal, a size, or a pair regresses
- [x] Focus visible on every control (`:focus-visible`, 2px accent, global)
- [x] Status announced once per phase via `role="status" aria-atomic="true"`; log lines do not announce
- [x] `prefers-reduced-motion`: the rail's auto-follow sets `scrollTop` — instant, never animated
- [x] Colour never the only cue: badges keep their words, layers keep their names
- [x] 44×44 target on Run/Clear/Copy at ≤900px; 8px spacing rhythm preserved
- [x] 375 / 768 / 1024 / 1440 widths: no horizontal scroll, no content under a fixed bar
- [ ] `npm run budget` shows the deltas (no new gate; ADR-0012)

## 6. Milestones

| # | Slice | Done when |
|---|---|---|
| 1 | Tokens + typography floor + `.panel-count` contrast | Grep finds no raw hex outside `:root`; 11px is gone |
| 2 | `RunBar` + `RunRail`, console markup migrated | A run's first log line is visible without scrolling; `data-testid="console"` unchanged |
| 3 | Live status node, sticky scroll, Clear/Copy | Screen-reader pass announces each phase exactly once |
| 4 ☑ | `@media (max-width: 900px)` layout | 768px and 375px screenshots show a stacked, usable page |
| 5 ☑ | Explorer inline errors + clamping feedback; milestone labels | Form errors sit beside their field; typed 150 becomes visible 100 |

Slices 1–3 are the feature. 4–5 are the same theme's small print and can land separately.

Landed: **1** as `5f2dd6d`, **2–3** in one commit (bar, rail, `useElapsed`, `runStatusText`) — the two share the
status node, so splitting them would have landed a bar with no sentence or a sentence with no bar. **4** as
`6eac982`, **5** as `8e4e9ef` (inline errors, visible clamping) and `a6fea6e` (milestone labels); the review pass
that finished them (bounded panel area, dead splitter at the breakpoint, scoped touch targets, errors that clear)
is the `fix(...)` commit on `integration/23-run-rail` that last touched this line.

## The header

The header is the title, one proposition sentence, and a right-aligned link row: **GitHub**, **API** and a
**References** popover (a `<details>`, closed by default). The milestone chips are gone — labelled or not, a row of
`M1 M2 M3` said nothing the README's "What works" section cannot say in full, and the header now carries the page's
only outbound links besides the login panel.

- The proposition is `Sentinel-2 → COG → NDVI, in your browser. No backend, no API key.` The leading `bbox →` went
  with the chips: the reader draws the box, so listing it first read as an unannounced step.
- `References` holds the README's nine links in its three groups (specs, data, software), byte-identical to
  `README.md`'s `## References`. Closed by default, so the links stay out of the a11y tree and out of unscoped
  listitem counts.
- `tests/header.spec.ts` owns the shape: exact hrefs, `target="_blank" rel="noreferrer"`, closed until clicked, and
  no horizontal overflow at 375px with the popover open or closed.
