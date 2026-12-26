// The Explorer's two form rules, pure and unit-tested (tests/explorer-form.test.ts):
// a date range must not run backwards, and out-of-range numbers are corrected
// visibly rather than searched silently (docs/design/run-rail.md §2.5).
//
// The returned `values` are what the form writes back into its inputs, and
// `search` is built from those same values — so the search that runs is the one
// the user can see.

import { DEFAULT_SEARCH, type SearchParams, type SceneSort } from "../editor/sample.ts";

/** The only fields that can be wrong: clamping corrects the numbers. */
export type ExplorerField = "from" | "to";

/** One message per offending field, keyed by the field that owns it. */
export type ExplorerErrors = Partial<Record<ExplorerField, string>>;

/** The form's values as shown, after clamping. */
export interface ExplorerValues {
  start: string;
  end: string;
  cloud: string;
  limit: string;
}

export interface ExplorerInput extends ExplorerValues {
  collection?: string;
  sort?: SceneSort;
}

/** The v1 datetime presets (#74) — a season window around today, so a search
 *  means something without typing four digits twice. */
export const DATE_PRESETS = [
  { id: "30d", label: "Last 30 days", days: 30 },
  { id: "90d", label: "Last 90 days", days: 90 },
  { id: "1y", label: "Last year", days: 365 },
] as const;

export type DatePresetId = (typeof DATE_PRESETS)[number]["id"];

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** A preset as a "start/end" interval, both ends closed, end = today.
 *  `today` is passed in so the preset is a pure function of the clock. */
export function presetRange(
  id: DatePresetId,
  today: Date = new Date(),
): { start: string; end: string } {
  const preset = DATE_PRESETS.find((candidate) => candidate.id === id) ?? DATE_PRESETS[0];
  const end = isoDay(today);
  const startDate = new Date(today.getTime() - preset.days * 86_400_000);
  return { start: isoDay(startDate), end };
}

export interface ExplorerCheck {
  /** Clamped values, to be written back into the inputs. */
  values: ExplorerValues;
  /** Field-owned messages; empty when the fields are sound. */
  errors: ExplorerErrors;
  /** Offending fields, in focus (and reading) order. */
  invalid: ExplorerField[];
  /** The search to run; null while any field is invalid. */
  search: SearchParams | null;
}

const DATE_ORDER = "The start date is after the end date.";

/** A number in range, or the fallback when the text is not a number at all. */
function numberIn(raw: string, min: number, max: number, fallback: number): number {
  const text = raw.trim();
  const parsed = text === "" ? Number.NaN : Number(text);
  const base = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(base, min), max);
}

function join(start: string, end: string): string {
  return `${start}/${end}`;
}

export function checkExplorer(input: ExplorerInput): ExplorerCheck {
  const cloud = numberIn(input.cloud, 0, 100, DEFAULT_SEARCH.maxCloud);
  const limit = Math.round(numberIn(input.limit, 1, 100, DEFAULT_SEARCH.limit));
  const values: ExplorerValues = {
    start: input.start,
    end: input.end,
    cloud: String(cloud),
    limit: String(limit),
  };

  const errors: ExplorerErrors = {};
  if (values.start !== "" && values.end !== "" && values.start > values.end) {
    errors.from = DATE_ORDER;
    errors.to = DATE_ORDER;
  }

  const invalid = (["from", "to"] as const).filter((field) => errors[field] !== undefined);

  const search: SearchParams | null =
    invalid.length === 0
      ? {
          ...(input.collection === undefined ? {} : { collection: input.collection }),
          ...(input.sort === undefined ? {} : { sort: input.sort }),
          datetime: join(values.start, values.end),
          maxCloud: cloud,
          limit,
        }
      : null;

  return { values, errors, invalid, search };
}

/**
 * Drop the errors a field owns once its value changes, so `aria-invalid` and the
 * message disappear as soon as the value is fixed rather than at the next
 * submit (run-rail.md §2.5). The date-order message sits beside both dates, so
 * editing either one re-decides the range and clears both.
 */
export function clearFieldErrors(errors: ExplorerErrors, field: ExplorerField): ExplorerErrors {
  if (errors[field] === undefined) return errors;
  const next = { ...errors };
  delete next[field];
  delete next.from;
  delete next.to;
  return next;
}
