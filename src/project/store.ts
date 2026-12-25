/**
 * Where the one project lives between reloads: a single IndexedDB row plus a
 * blob store, with the one-time `localStorage` migration (#78).
 *
 * The row holds the snapshot; the blobs hold layer bytes under `blobs/<id>`.
 * Splitting them is what makes an autosave cheap: the debounced write usually
 * changes the script and nothing else, and rewriting MiBs of layer bytes every
 * two seconds would make autosave the slowest thing on the page. So `save()`
 * compares the incoming snapshot against the stored one and writes only what
 * changed.
 *
 * Everything here is best-effort in the same sense as `src/jobs.ts`: a private
 * window or a refused quota makes the write fail silently — the page keeps
 * working, it just will not survive a reload — and only the quota prompt is
 * allowed to be loud, because evicting is a decision the user has to make.
 */

import {
  AUTOSAVE_DEBOUNCE_MS,
  LEGACY_BBOX_KEY,
  LEGACY_DRAFT_KEY,
  PROJECT_DB_NAME,
  PROJECT_QUOTA_WARN_BYTES,
  PROJECT_ROW,
  PROJECT_STORE,
  PROJECT_SCHEMA_VERSION,
  blobPath,
  buildSnapshot,
  projectCompatibilityError,
  type ProjectSnapshot,
  type SnapshotInput,
  type StoredLayer,
} from "./schema.ts";
import type { BBox } from "../worker/protocol.ts";

/** The one object store besides the blobs: the snapshot row. */
const BLOBS_STORE = "blobs";

interface SnapshotRow {
  id: typeof PROJECT_ROW;
  snapshot: ProjectSnapshot;
}

/** Open (and on first open, create) the database. Resolves `null` where IDB is absent. */
function openDatabase(): Promise<IDBDatabase | null> {
  const factory = (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;
  if (factory === undefined) return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(PROJECT_DB_NAME, PROJECT_SCHEMA_VERSION);
    } catch {
      // Private mode refuses `open` outright in some browsers.
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PROJECT_STORE))
        db.createObjectStore(PROJECT_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(BLOBS_STORE)) db.createObjectStore(BLOBS_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

/** One transaction, resolved with its result; every error becomes `null`. */
function transact<T>(
  db: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T | null> {
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(stores, mode);
    } catch {
      resolve(null);
      return;
    }
    let settled: T | null = null;
    let failed = false;
    tx.oncomplete = () => resolve(failed ? null : settled);
    tx.onerror = () => {
      failed = true;
      resolve(null);
    };
    tx.onabort = () => resolve(null);
    void Promise.resolve()
      .then(() => body(tx))
      .then((value) => {
        settled = value;
      })
      .catch(() => {
        failed = true;
        try {
          tx.abort();
        } catch {
          // already finished
        }
      });
  });
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export interface SavedProject {
  /** Bytes written in this save, for the quota prompt. */
  bytes: number;
  /** True when the snapshot was byte-identical to the stored one (no write). */
  unchanged: boolean;
}

/**
 * Write a snapshot. Blobs are written only for layers whose bytes changed, and
 * blobs of layers that are gone are deleted — so the store cannot grow past
 * what the project names.
 */
export async function saveProject(
  snapshot: ProjectSnapshot,
  blobs: ReadonlyMap<string, ArrayBuffer>,
): Promise<SavedProject | null> {
  const db = await openDatabase();
  if (db === null) return null;
  try {
    return await transact(db, [PROJECT_STORE, BLOBS_STORE], "readwrite", async (tx) => {
      const rows = tx.objectStore(PROJECT_STORE);
      const blobStore = tx.objectStore(BLOBS_STORE);
      const previous = (await requestValue(rows.get(PROJECT_ROW))) as SnapshotRow | undefined;
      if (
        previous !== undefined &&
        JSON.stringify(previous.snapshot) === JSON.stringify(snapshot)
      ) {
        return { bytes: 0, unchanged: true };
      }
      rows.put({ id: PROJECT_ROW, snapshot } satisfies SnapshotRow);

      let bytes = 0;
      const keep = new Set<string>();
      for (const layer of snapshot.layers) {
        if (layer.blob === undefined) continue;
        keep.add(layer.blob);
        const data = blobs.get(blobPath(layer.id));
        if (data === undefined) continue;
        blobStore.put(data, layer.blob);
        bytes += data.byteLength;
      }
      const keys = (await requestValue(blobStore.getAllKeys())) as string[];
      for (const key of keys) if (!keep.has(key)) blobStore.delete(key);
      return { bytes, unchanged: false };
    });
  } finally {
    db.close();
  }
}

/** The stored project, or `null` when there is none (or IDB is unusable). */
export async function loadProject(): Promise<{
  snapshot: ProjectSnapshot;
  blobs: Map<string, ArrayBuffer>;
} | null> {
  const db = await openDatabase();
  if (db === null) return null;
  try {
    return await transact(db, [PROJECT_STORE, BLOBS_STORE], "readonly", async (tx) => {
      const row = (await requestValue(tx.objectStore(PROJECT_STORE).get(PROJECT_ROW))) as
        | SnapshotRow
        | undefined;
      if (row === undefined) return null;
      // A row this build cannot read is treated as no project at all: guessing
      // at a newer snapshot would drop fields its author wrote.
      if (projectCompatibilityError(row.snapshot).message !== null) return null;
      const blobStore = tx.objectStore(BLOBS_STORE);
      const blobs = new Map<string, ArrayBuffer>();
      for (const layer of row.snapshot.layers) {
        if (layer.blob === undefined) continue;
        const data = (await requestValue(blobStore.get(layer.blob))) as ArrayBuffer | undefined;
        if (data !== undefined) blobs.set(blobPath(layer.id), data);
      }
      return { snapshot: row.snapshot, blobs };
    });
  } finally {
    db.close();
  }
}

/**
 * What the store currently costs, and whether that is past the warning line.
 *
 * The browser's `estimate()` includes everything this origin stores, which is
 * what the quota will actually measure; the 200 MB product limit is applied on
 * top so a project cannot quietly grow into "the browser happened to allow it".
 */
export async function projectUsage(): Promise<{
  used: number;
  quota: number | null;
  warn: boolean;
} | null> {
  const storage = (globalThis as unknown as { navigator?: { storage?: StorageManager } }).navigator
    ?.storage;
  if (storage?.estimate === undefined) return null;
  try {
    const estimate = await storage.estimate();
    const used = estimate.usage ?? 0;
    return {
      used,
      quota: estimate.quota ?? null,
      warn: used >= PROJECT_QUOTA_WARN_BYTES,
    };
  } catch {
    return null;
  }
}

/**
 * Evict: delete every blob whose layer is not `keep`, leaving those layers as
 * descriptors. Their `restore` verdict is recomputed — `restored` becomes
 * `re-derived` or `gone` — so the UI's promise after an eviction matches what
 * a reload will actually do (#79).
 */
export async function evictProjectLayers(
  keepLayerIds: ReadonlySet<string>,
): Promise<ProjectSnapshot | null> {
  const db = await openDatabase();
  if (db === null) return null;
  try {
    return await transact(db, [PROJECT_STORE, BLOBS_STORE], "readwrite", async (tx) => {
      const rows = tx.objectStore(PROJECT_STORE);
      const blobStore = tx.objectStore(BLOBS_STORE);
      const row = (await requestValue(rows.get(PROJECT_ROW))) as SnapshotRow | undefined;
      if (row === undefined) return null;
      const layers: StoredLayer[] = row.snapshot.layers.map((layer) => {
        if (layer.blob === undefined || keepLayerIds.has(layer.id)) return layer;
        blobStore.delete(layer.blob);
        const kept: StoredLayer = {
          ...layer,
          restore: layer.item === undefined ? "gone" : "re-derived",
        };
        delete kept.blob;
        return kept;
      });
      const snapshot: ProjectSnapshot = { ...row.snapshot, layers };
      rows.put({ id: PROJECT_ROW, snapshot } satisfies SnapshotRow);
      return snapshot;
    });
  } finally {
    db.close();
  }
}

/** Remove the project entirely (used by the migration's own tests, and by "forget"). */
export async function clearProject(): Promise<void> {
  const db = await openDatabase();
  if (db === null) return;
  try {
    await transact(db, [PROJECT_STORE, BLOBS_STORE], "readwrite", (tx) => {
      tx.objectStore(PROJECT_STORE).clear();
      tx.objectStore(BLOBS_STORE).clear();
    });
  } finally {
    db.close();
  }
}

/** What the legacy migration found, so the caller can decide whether to prompt. */
export interface LegacyDraft {
  script: string;
  aoi: BBox | null;
}

/**
 * Read the pre-#78 `localStorage` draft, if this browser has one.
 *
 * The key is documented in `docs/worker-protocol.md` but no shipped build is
 * known to have written it — the editor kept its text in React state. The read
 * costs one `getItem` and makes the migration real for a build that did write
 * it; an absent key simply returns `null` and nothing is prompted.
 */
export function readLegacyDraft(): LegacyDraft | null {
  let store: Pick<Storage, "getItem"> | undefined;
  try {
    store = (globalThis as unknown as { localStorage?: Pick<Storage, "getItem"> }).localStorage;
  } catch {
    return null;
  }
  if (store === undefined) return null;
  let script: string | null = null;
  let bbox: string | null = null;
  try {
    script = store.getItem(LEGACY_DRAFT_KEY);
    bbox = store.getItem(LEGACY_BBOX_KEY);
  } catch {
    return null;
  }
  if (script === null) return null;
  return { script, aoi: parseLegacyBbox(bbox) };
}

/** A stored bbox is `[w,s,e,n]` as JSON, or `"w,s,e,n"`; anything else is no AOI. */
function parseLegacyBbox(raw: string | null): BBox | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = raw.split(",").map((part) => Number(part.trim()));
  }
  if (!Array.isArray(value) || value.length !== 4) return null;
  const numbers = value.map((entry) => (typeof entry === "number" ? entry : Number.NaN));
  if (numbers.some((entry) => !Number.isFinite(entry))) return null;
  const [west, south, east, north] = numbers as BBox;
  if (west >= east || south >= north) return null;
  return [west, south, east, north];
}

/**
 * The one-time migration (#78): turn the legacy draft into the project, then
 * delete the old keys so it never runs twice.
 *
 * Returns the snapshot that was written, or `null` when there was nothing to
 * migrate. Deliberately does **not** overwrite an existing project: a browser
 * that already has one has already migrated (or the user already worked), and
 * replacing their work with a stale draft is the one unforgivable outcome.
 */
export async function migrateLegacyDraft(options: {
  /** The basemap the page is showing, for the migrated snapshot's view. */
  basemap: string;
  backend?: string | null;
  /** Injected for tests. */
  now?: Date;
}): Promise<ProjectSnapshot | null> {
  const draft = readLegacyDraft();
  if (draft === null) return null;
  const existing = await loadProject();
  if (existing !== null) {
    // Already migrated in a previous session; just forget the stale keys.
    deleteLegacyDraft();
    return null;
  }
  const input: SnapshotInput = {
    script: draft.script,
    // Migrated text is by definition not the untouched sample.
    sample: false,
    aoi: draft.aoi,
    basemap: options.basemap,
    layers: [],
    runs: [],
    jobs: [],
    tools: [],
    backend: options.backend ?? null,
  };
  if (options.now !== undefined) input.now = options.now;
  const snapshot = buildSnapshot(input);
  const saved = await saveProject(snapshot, new Map());
  if (saved === null) return null; // IDB refused: keep the draft for a later try
  deleteLegacyDraft();
  return snapshot;
}

/** Remove the legacy keys; a private window's refusal is not worth a word. */
function deleteLegacyDraft(): void {
  try {
    const store = (globalThis as unknown as { localStorage?: Storage }).localStorage;
    store?.removeItem(LEGACY_DRAFT_KEY);
    store?.removeItem(LEGACY_BBOX_KEY);
  } catch {
    // No storage, or it refuses removal: nothing to do.
  }
}

/**
 * The debounced writer behind autosave (#78): call `schedule()` on every edit.
 *
 * Two seconds after the last edit, and immediately on `visibilitychange` (a
 * tab being hidden is the last moment a write is guaranteed to happen before
 * the browser may kill it). One write in flight at a time: an edit during a
 * write schedules the next one instead of racing it. A `flush()` with nothing
 * scheduled since the last write does nothing — the `visibilitychange` handler
 * fires on every tab switch, and rebuilding the snapshot each time would be
 * pure waste.
 */
export class Autosaver {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  /**
   * The stored project is out of date with what `build()` would return. Starts
   * true because nothing has been written yet, so the first `flush()` (which
   * a caller uses as "write now") has work to do.
   */
  private dirty = true;
  /** A write is in flight or queued; a second flush folds into it. */
  private writing_queued = false;
  private readonly build: () => {
    snapshot: ProjectSnapshot;
    blobs: Map<string, ArrayBuffer>;
  } | null;
  private readonly onSaved: ((result: SavedProject | null) => void) | undefined;

  constructor(
    build: () => { snapshot: ProjectSnapshot; blobs: Map<string, ArrayBuffer> } | null,
    onSaved?: (result: SavedProject | null) => void,
  ) {
    this.build = build;
    this.onSaved = onSaved;
  }

  schedule(): void {
    this.dirty = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), AUTOSAVE_DEBOUNCE_MS);
  }

  /** Write now, cancelling the pending timer. Awaited by tests and `visibilitychange`. */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) return this.writing;
    if (this.writing_queued) return this.writing;
    this.writing_queued = true;
    this.writing = this.writing.then(async () => {
      this.writing_queued = false;
      if (!this.dirty) return;
      this.dirty = false;
      const built = this.build();
      if (built === null) return;
      const result = await saveProject(built.snapshot, built.blobs);
      this.onSaved?.(result);
    });
    return this.writing;
  }

  /** Stop the timer (unmount). A write already in flight is left to finish. */
  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
