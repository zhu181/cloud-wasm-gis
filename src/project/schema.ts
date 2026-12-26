/**
 * The v1 project model (#78, #79): what the page remembers across a reload,
 * and what a `.cwgp` file contains.
 *
 * Two decisions shape this file, and everything else follows from them.
 *
 * **IndexedDB, not `localStorage`.** A project holds layer bytes (a 512 px PNG
 * is tens of KiB, a COG is MiB), so the substrate has to hold blobs and answer
 * `estimate()` for the quota prompt. `localStorage` is a synchronous string
 * map capped at ~5 MB — it survives only as the *legacy* home the one-time
 * migration reads (#78).
 *
 * **One project per origin.** No project list, no switcher: the page always
 * opens the same project, and a different one arrives by importing a file
 * (#78). That keeps restore deterministic — there is exactly one thing to
 * restore — and makes the file the only multi-project mechanism, which is also
 * the only one that crosses machines.
 *
 * **Layers are descriptors.** A layer is saved as *what it is* (its bytes when
 * they are the page's own, its provenance Item, the script that made it), not
 * as a promise that the bytes will still be there (#79). On restore a layer is
 * either `restored` (bytes survived), `re-derived` (re-run the script, re-fetch
 * the Item) or `gone` (evicted, and the file it came from is not addressable).
 * Those three words are the UI's vocabulary, so they are the model's.
 *
 * The file is a zip of `manifest.json` plus one entry per stored blob, with a
 * `schemaVersion` integer that every future reader must branch on (#78).
 */

import type { BBox, StacItem } from "../worker/protocol.ts";
import type { LayerProvenance } from "../map/layers.ts";
import type { RunInitiator } from "../shell/run-initiator.ts";

/**
 * The one version this build writes. A reader accepts exactly this: there is
 * no v1 to migrate from *inside* the file, because v1 is the first. The legacy
 * `localStorage` draft is handled by `migrateLegacyDraft`, not by this number.
 */
export const PROJECT_SCHEMA_VERSION = 1;

/** `.cwgp` — "cloud wasm GIS project". The extension the download uses. */
export const PROJECT_FILE_EXTENSION = "cwgp";

/** Where the one project lives inside IndexedDB. */
export const PROJECT_DB_NAME = "cloud-wasm-gis";
export const PROJECT_STORE = "project";
/** The single row: one project per origin (#78). */
export const PROJECT_ROW = "current";

/**
 * The legacy `localStorage` autosave (#78's migration source).
 *
 * No build ever wrote this key — the editor's "localStorage autosave" is
 * described in `docs/worker-protocol.md` §1/§3 but the code kept the script in
 * React state only. The migration reads it anyway: a reader that does not know
 * the key cannot import from a build that did write it, and an absent key costs
 * one `getItem`. `cloud-wasm-gis.draft` is the name the layout doc uses.
 */
export const LEGACY_DRAFT_KEY = "cloud-wasm-gis.draft";
/** The pre-#78 bbox key some builds used beside the draft. */
export const LEGACY_BBOX_KEY = "cloud-wasm-gis.bbox";

/** Debounce for autosave: 2 s after the last edit, plus on `visibilitychange`. */
export const AUTOSAVE_DEBOUNCE_MS = 2000;

/**
 * The quota the UI warns against (#78): 80 % of a 200 MB hard limit. The
 * browser's own quota is usually larger; the page's limit is the product's,
 * because a project that needs more than this is a project that belongs in a
 * file or in openEO, not in a browser.
 */
export const PROJECT_QUOTA_BYTES = 200 * 1024 * 1024;
export const PROJECT_QUOTA_WARN_RATIO = 0.8;
export const PROJECT_QUOTA_WARN_BYTES = PROJECT_QUOTA_BYTES * PROJECT_QUOTA_WARN_RATIO;

/** Run history caps (#79): metadata + capped logs, last 50 Runs, ~200 KB. */
export const MAX_RUN_HISTORY = 50;
export const MAX_RUN_LOG_LINES = 40;
export const MAX_RUN_HISTORY_BYTES = 200 * 1024;

/** The basemap id, as `src/map/basemaps.ts` names it. */
export type ProjectBasemap = string;

/**
 * A layer as the project stores it.
 *
 * `blob` names an entry in the same container (`.cwgp`) or row (IndexedDB):
 * `blobs/<id>` holds the layer's own bytes. A layer without a blob is a
 * descriptor — the bytes are gone, and restoring it means re-deriving them.
 */
export interface StoredLayer {
  id: string;
  name: string;
  kind: "png" | "cog";
  provenance: LayerProvenance;
  opacity: number;
  visible: boolean;
  /** The Run that produced it; part of the reproducibility record (#79). */
  runId: string;
  /** The provenance Item, verbatim (ADR-0005) — the re-fetch handle. */
  item?: StacItem;
  /** A PNG's placement. A COG carries its own georeferencing. */
  bbox?: BBox;
  /** `blobs/<id>` when the bytes survived, absent when they did not. */
  blob?: string;
  /**
   * What restoring this layer means. Computed on save from whether the bytes
   * are stored and whether the Item is addressable — never guessed on load.
   */
  restore: "restored" | "re-derived" | "gone";
}

/** One Run in the history (#79): metadata and capped logs, never full stdout. */
export interface StoredRun {
  runId: string;
  /** ISO 8601. */
  startedAt: string;
  durationMs: number;
  /** `ok` | `error` | `cancelled` | `interrupted` (reload mid-run, #79). */
  status: "ok" | "error" | "cancelled" | "interrupted";
  /** The last `MAX_RUN_LOG_LINES` lines, oldest first. */
  logs: string[];
  error?: string;
  layerIds: string[];
  /** What started it: the Run button, an agent tool, … (run-initiator.ts). */
  initiator: RunInitiator;
}

/**
 * The reproducibility record (#79): enough to say *what* produced a layer, not
 * enough to re-run it (the bytes and the token are elsewhere, deliberately).
 */
export interface ReproRecord {
  /** Hash of the script revision that ran (FNV-1a over the text). */
  scriptHash: string;
  /** Tool ids and the catalogue version they were validated against. */
  tools: { id: string; catalogueVersion: string }[];
  /** The STAC Items the Run touched. */
  stacItemIds: string[];
  /** The backend the Run talked to, or null for a keyless Run. */
  backend: string | null;
}

/** An openEO job reference (#79): an id and a title, re-queried on open. */
export interface StoredJobRef {
  id: string;
  title: string;
  submittedAt: string;
}

/** Everything a project is (#78). */
export interface ProjectSnapshot {
  schemaVersion: number;
  /** ISO 8601, when this snapshot was written. */
  savedAt: string;
  script: string;
  /** The editor's own state: whether the text is still the untouched sample. */
  editor: { sample: boolean };
  aoi: BBox | null;
  view: { basemap: ProjectBasemap };
  /** Display order: first is the topmost layer (worker-protocol §3). */
  layers: StoredLayer[];
  runs: StoredRun[];
  jobs: StoredJobRef[];
  repro: ReproRecord;
}

/**
 * The parts of the page a snapshot is built from. Narrower than the app's own
 * state on purpose: the builder takes exactly what it stores, so a new field
 * is a compile error here rather than a silent omission from the file.
 */
export interface SnapshotInput {
  script: string;
  /** True when the text is byte-identical to `SAMPLE_SCRIPT` (the untouched sample). */
  sample: boolean;
  aoi: BBox | null;
  basemap: ProjectBasemap;
  /** Display order, first is topmost; each layer's bytes, when still held. */
  layers: readonly { layer: SaveableLayer; bytes: ArrayBuffer | undefined }[];
  runs: readonly StoredRun[];
  jobs: readonly StoredJobRef[];
  /** The tool ids the catalogue validated for the current script (may be empty). */
  tools: readonly { id: string; catalogueVersion: string }[];
  backend: string | null;
  now?: Date;
}

/** The layer fields a snapshot keeps — `MapLayer` minus the live-only parts. */
export interface SaveableLayer {
  id: string;
  name: string;
  kind: "png" | "cog";
  provenance: LayerProvenance;
  opacity: number;
  visible: boolean;
  runId: string;
  item?: StacItem;
  bbox?: BBox;
}

/**
 * Build the snapshot from live state. Pure — the caller writes it wherever
 * (IndexedDB row, `.cwgp` manifest) — so the file's contents are unit-testable
 * without a browser store.
 *
 * The `restore` verdict is computed here, from the two facts that decide it:
 * are the bytes at hand (`bytes !== undefined`), and is there a handle to
 * re-derive them from (a provenance Item to re-fetch)? Bytes win; an Item is
 * the fallback; neither is `gone` (#79).
 */
export function buildSnapshot(input: SnapshotInput): ProjectSnapshot {
  const savedAt = (input.now ?? new Date()).toISOString();
  const layers = input.layers.map(({ layer, bytes }): StoredLayer => {
    const stored: StoredLayer = {
      id: layer.id,
      name: layer.name,
      kind: layer.kind,
      provenance: layer.provenance,
      opacity: layer.opacity,
      visible: layer.visible,
      runId: layer.runId,
      restore: restoreVerdict(bytes, layer.item),
    };
    if (layer.item !== undefined) stored.item = layer.item;
    if (layer.bbox !== undefined) stored.bbox = layer.bbox;
    if (bytes !== undefined) stored.blob = blobPath(layer.id);
    return stored;
  });
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    savedAt,
    script: input.script,
    editor: { sample: input.sample },
    aoi: input.aoi,
    view: { basemap: input.basemap },
    layers,
    runs: capRunHistory(input.runs),
    jobs: input.jobs.slice(0, MAX_JOBS_STORED),
    repro: {
      scriptHash: scriptHash(input.script),
      tools: input.tools.map((tool) => ({ id: tool.id, catalogueVersion: tool.catalogueVersion })),
      stacItemIds: layers.flatMap((layer) => (layer.item === undefined ? [] : [layer.item.id])),
      backend: input.backend,
    },
  };
}

/** How many openEO job refs a project keeps; the panel shows fewer. */
export const MAX_JOBS_STORED = 8;

/** Bytes at hand → restored; an Item to re-fetch → re-derived; else gone. */
export function restoreVerdict(
  bytes: ArrayBuffer | undefined,
  item: StacItem | undefined,
): StoredLayer["restore"] {
  if (bytes !== undefined) return "restored";
  if (item !== undefined) return "re-derived";
  return "gone";
}

/**
 * Keep the newest `MAX_RUN_HISTORY` runs with their logs capped, then drop the
 * oldest runs until the total fits `MAX_RUN_HISTORY_BYTES` (#79). Estimated
 * with `JSON.stringify`, which is what the write costs anyway.
 */
export function capRunHistory(runs: readonly StoredRun[]): StoredRun[] {
  const capped = runs.slice(0, MAX_RUN_HISTORY).map((run) => ({
    ...run,
    logs: run.logs.slice(-MAX_RUN_LOG_LINES),
  }));
  while (capped.length > 0 && JSON.stringify(capped).length > MAX_RUN_HISTORY_BYTES) {
    capped.pop();
  }
  return capped;
}

/** What the loader hands back: the snapshot plus the blobs it can restore. */
export interface LoadedProject {
  snapshot: ProjectSnapshot;
  /** `blobs/<id>` → bytes, for the layers whose `restore` is `restored`. */
  blobs: Map<string, ArrayBuffer>;
}

/** The one file at the root of a `.cwgp` zip. */
export const MANIFEST_ENTRY = "manifest.json";

/** Where a layer's bytes live inside the container. */
export function blobPath(layerId: string): string {
  return `blobs/${layerId}`;
}

/** FNV-1a, 32-bit, hex — a cheap "did the script change" fingerprint. */
export function scriptHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** `NDVI.cwgp` — the download name for the current project. */
export function projectFileName(now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `project-${day}.${PROJECT_FILE_EXTENSION}`;
}

/**
 * True when a manifest is a project this build can open — exactly at
 * `PROJECT_SCHEMA_VERSION`, or one *newer* (read-only, #84): a newer build's
 * file is a superset of this one, so its script and layers are still readable;
 * refusing it outright would be worse than the read-only open.
 *
 * Deliberately strict about the *required* fields, because silently opening a
 * manifest that lacks them is how a project loses its layers. Unknown
 * additional fields are ignored rather than fatal — they are what a newer
 * build wrote and this one cannot interpret.
 */
export function isProjectManifest(value: unknown): value is ProjectSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<ProjectSnapshot>;
  return (
    typeof candidate.schemaVersion === "number" &&
    typeof candidate.script === "string" &&
    Array.isArray(candidate.layers) &&
    Array.isArray(candidate.runs)
  );
}

/**
 * Why a file cannot be *written* back as-is, or `null` when it can. #84 pins
 * the one exception: a file from a newer build opens **read-only** with a
 * warning, because dropping the fields it wrote is how a project loses its
 * layers.
 */
export interface Compatibility {
  /** The message the UI shows (import notice, gallery row). */
  message: string | null;
  /** A newer-schemaVersion file: readable, never autosaved over (#84). */
  readOnly: boolean;
}

/** Classify a manifest this build just read. */
export function projectCompatibilityError(manifest: unknown): Compatibility {
  if (typeof manifest !== "object" || manifest === null) {
    return { message: "this file is not a project", readOnly: false };
  }
  const version = (manifest as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== "number") {
    return { message: "this file has no schemaVersion", readOnly: false };
  }
  if (version > PROJECT_SCHEMA_VERSION) {
    return {
      message:
        `this project was saved by a newer build (schemaVersion ${version}); this build reads ` +
        `${PROJECT_SCHEMA_VERSION}. It is open read-only: edit or export it to make a writable copy.`,
      readOnly: true,
    };
  }
  if (version < PROJECT_SCHEMA_VERSION) {
    return {
      message: `this project is from an older schema (schemaVersion ${version}) that no build can migrate`,
      readOnly: false,
    };
  }
  return { message: null, readOnly: false };
}
