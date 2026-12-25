# Job ids outlive the tab; tokens do not

Status: **Accepted.**

A CDSE batch job takes minutes: the documented live run spent 164 s between `submit()` and the job's first
`running` poll, and the pipeline itself ran for over two minutes after that. During all of it, the only record
that the job exists was a `JobHandle` living inside the single long-lived Worker (ADR-0004) — and that Worker
dies with the document. A reload, a closed tab, or a plugin-timeout restart threw away a job the user had
already paid for, and there was no way to ask a saved handle anything: `job.result()` is a live call, and
`ctx.openeo` could only reach jobs `submit()` had created *in this Worker*.

The alternative shapes were considered and rejected:

- **Persist the `JobHandle`'s state on the shell and rebuild it on load** — the same thing with more moving
  parts: the handle is a closure over a session token and a Worker; what survives a reload is exactly
  `{ id, title, submittedAt }`, and pretending otherwise invents a serialisation format for something the
  server already owns.
- **`SharedWorker` + `Atomics.wait`** — rejected for the whole app in ADR-0011's sibling discussion: it buys
  persistence for the Worker, not the document, and adds a second lifetime model to debug.
- **Auto-resume on page load** — polling a job silently spends the user's CDSE credits and makes the page's
  first request depend on a token the user has not pasted yet. It also contradicts the canvas: nothing runs
  unless the user runs it.

**Decision**

1. `submit()` announces the job in a structured log payload —
   `{ kind: "openeo-job", job: { id, title, submittedAt } }`, the same side-channel `ctx.stac.search` already
   uses for `stac-items` — and the shell stores it in `localStorage` under `cloud-wasm-gis.jobs`, newest first,
   deduplicated by id, capped at 8 (`src/jobs.ts`).
2. `ctx.openeo.job(id)` re-attaches: same `JobHandle`, same methods, no `POST /jobs`. It requires a session
   token first, exactly like every other call, so a stored id is inert on its own.
3. The Jobs panel shows what was stored, with an age (`"12 min ago"`), and **"Load script"** — which writes the
   resume script into the editor and stops there. The user presses Run (visible in the console, like every
   other script), the run polls `status()` every 5 s with `ctx.checkCancel()` in the loop, then reads the result
   through the §6b chain.
4. Storage holds ids and titles, never the token, never the backend URL. A write failure (private mode, quota)
   is silent: the job is submitted either way.

**Consequences**

- A job survives a reload, a crash, and a different browser profile — as long as the user pastes a token again,
  because that part is deliberately still memory-only (ADR-0010/0011). The pair "stored id, no token" degrades
  to an `OPONEO_AUTH` the login panel already explains.
- The resumable script clips its window to the result's own bbox *and* the drawn AOI: the AOI may have moved
  since submission, and the job's spatial extent is a fact the result carries, not the editor.
- The panel shows where a remembered job stands: since #80 it polls `GET /jobs/{id}` for status, within CDSE's
  limits (12 requests per minute and 2 concurrent job processes per user — `src/jobsPolling.ts` keeps one
  request in flight at a 15 s cadence, backs off on 429/5xx, and stops on 401 so the panel can ask for a fresh
  paste). The earlier promise that the panel never polls is amended: a status read costs no credits and runs
  no computation, but it is still a request, so it stops the moment there is nothing unfinished to watch.
  Re-attaching is still a click that generates a script — nothing submits, fetches results, or spends.
- The observed status is session memory, not stored state: the entry stays `{ id, title, submittedAt }` and a
  reload simply asks again, so a stale chip can never outlive the fact it described. `Forget` removes the id
  and leaves the job running on the server, which the button's title says out loud.
- Job titles are user data written into generated code; `resumeScript` strips backticks, `$` and quotes from the
  layer title so a hostile or merely weird title cannot break the script it is embedded in
  (`tests/search-script.test.ts` holds that line).
- What this does *not* give: a job's progress across reloads without running a script, or a cross-device list.
  Both would need the optional backend to own the list — and ADR-0011 says the app must stay useful without it.
