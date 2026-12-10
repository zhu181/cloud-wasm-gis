/**
 * The one thing the shell remembers: openEO jobs that were submitted.
 *
 * A CDSE job takes minutes (the documented run spent 164 s between submit
 * and start). But the only record of it was the `JobHandle` living inside a
 * Worker that dies with the document — so a reload threw away server work
 * already paid for, and there was no way to ask a saved `JobHandle` after the
 * fact. ADR-0015 records the decision; this module is the store.
 *
 * Stored: the id, a title to recognise it by, and when it was submitted.
 * Nothing is fetched on load and nothing is polled in the background — the
 * panel re-attaches only when the user asks it to.
 *
 * Confidentiality: **job ids and titles only.** The access token and the
 * backend URL stay memory-only (ADR-0011) — a job id is not a credential on
 * its own, because every CDSE API route is public and needs the token on
 * top. So a stored job is useless without a fresh paste, which is exactly
 * the confirmation the panel asks for before re-attaching; nothing is polled
 * in the background and no result is fetched without a run.
 *
 * Same reasoning as the basemap choice and the last bbox: a convenience the
 * app can lose without loss of truth, so a write failure is silent (private
 * mode, storage disabled) — the job is submitted either way.
 */

export const JOBS_KEY = "cloud-wasm-gis.jobs";

/** How many ids to keep. A history, not an archive. */
export const MAX_JOBS = 8;

export interface StoredJob {
  readonly id: string;
  readonly title: string;
  /** ISO 8601, when `submit()` returned — the clock starts at `created`. */
  readonly submittedAt: string;
}

/**
 * The little of `localStorage` this module needs. Declared locally rather than
 * using the DOM's `Storage`: this file is also type-checked by the Node test
 * project, which has no DOM lib — and the browser store is the *only* DOM
 * thing the shell remembers, so a two-method interface is the whole surface.
 */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The store, or `null` where there is none (SSR, private mode, a stub). */
function store(): KeyValueStore | null {
  const found = (globalThis as unknown as { localStorage?: KeyValueStore }).localStorage;
  return found ?? null;
}

export function isStoredJob(value: unknown): value is StoredJob {
  if (typeof value !== "object" || value === null) return false;
  const job = value as Record<string, unknown>;
  return (
    typeof job.id === "string" &&
    job.id.trim() !== "" &&
    typeof job.title === "string" &&
    typeof job.submittedAt === "string"
  );
}

/** Everything stored, newest first; corrupt entries are silently skipped. */
export function loadJobs(): StoredJob[] {
  let raw: string | null = null;
  try {
    raw = store()?.getItem(JOBS_KEY) ?? null;
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isStoredJob) : [];
  } catch {
    return [];
  }
}

function write(jobs: readonly StoredJob[]): void {
  try {
    store()?.setItem(JOBS_KEY, JSON.stringify(jobs.slice(0, MAX_JOBS)));
  } catch {
    // Private mode or a full quota: the job is still submitted, the panel
    // just will not survive a reload.
  }
}

/**
 * Store a submitted job. Returns the new list.
 *
 * Deduplicated by id, newest first, capped at `MAX_JOBS`.
 */
export function rememberJob(job: StoredJob): StoredJob[] {
  const known = loadJobs().filter((each) => each.id !== job.id);
  const next = [job, ...known].slice(0, MAX_JOBS);
  write(next);
  return next;
}

/** Drop one job (it finished, or the user no longer cares). */
export function forgetJob(id: string): StoredJob[] {
  const next = loadJobs().filter((job) => job.id !== id);
  write(next);
  return next;
}

/** "just now" / "12 min ago" / "3 h ago" / the date — rounded, never precise. */
export function describeAge(submittedAt: string, now = Date.now()): string {
  const then = Date.parse(submittedAt);
  if (Number.isNaN(then)) return "";
  const minutes = Math.floor(Math.max(0, now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(then).toISOString().slice(0, 10);
}
