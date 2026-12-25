/**
 * The restore/autosave seam between `App` and the project store (#78, #79).
 *
 * `App` owns the live state; this module owns the two conversations with
 * persistence:
 *
 * **On boot** — migrate the legacy draft (once, silently), then load the
 * stored project. What comes back is a `RestoredState` the caller applies to
 * its own state setters; nothing here touches React directly, so the whole
 * flow is testable without a component.
 *
 * **After boot** — an `Autosaver` whose `build()` snapshots the caller's
 * *current* state through the getters given here. The saver lives across
 * renders in a ref, so its dirty flag survives; the getters must read refs,
 * not closures, for the same reason.
 *
 * Run history is appended by the caller at run end (`recordRun`), because the
 * caller is where a run's outcome and logs are already in hand.
 */

import {
  buildSnapshot,
  type ProjectSnapshot,
  type SnapshotInput,
  type StoredJobRef,
  type StoredLayer,
  type StoredRun,
} from "./schema.ts";
import { Autosaver, loadProject, migrateLegacyDraft, saveProject } from "./store.ts";
import type { BBox } from "../worker/protocol.ts";

/** A layer that came back from storage: its descriptor and, if kept, its bytes. */
export interface RestoredLayer {
  layer: StoredLayer;
  /** `undefined` when the layer's verdict is `re-derived` or `gone`. */
  bytes: ArrayBuffer | undefined;
}

/** What boot restore hands the page, or `null` for "start fresh". */
export interface RestoredState {
  script: string;
  /** False when the stored text differs from the sample the editor starts with. */
  sample: boolean;
  aoi: BBox | null;
  basemap: string;
  layers: RestoredLayer[];
  runs: StoredRun[];
  jobs: StoredJobRef[];
}

/** The decision to make about a restored layer, in the UI's own words (#79). */
export type RestoreAction = "restored" | "re-derived" | "gone";

/** Which of the three fates each restored layer meets, keyed by layer id. */
export function restoreActions(layers: readonly RestoredLayer[]): Record<string, RestoreAction> {
  const actions: Record<string, RestoreAction> = {};
  for (const { layer } of layers) actions[layer.id] = layer.restore;
  return actions;
}

/** Boot persistence: migrate once, then read. Independent failures stay silent. */
export async function restoreProject(basemap: string): Promise<RestoredState | null> {
  await migrateLegacyDraft({ basemap });
  const loaded = await loadProject();
  if (loaded === null) return null;
  const { snapshot, blobs } = loaded;
  return {
    script: snapshot.script,
    sample: snapshot.editor.sample,
    aoi: snapshot.aoi,
    basemap: snapshot.view.basemap,
    layers: snapshot.layers.map((layer) => ({
      layer,
      bytes: layer.blob === undefined ? undefined : (blobs.get(layer.blob) ?? undefined),
    })),
    runs: snapshot.runs,
    jobs: snapshot.jobs,
  };
}

/** What a project snapshot is built from, read live (refs, not closures). */
export interface ProjectSource {
  script: () => string;
  /** Whether the current text is byte-identical to the untouched sample. */
  sample: () => boolean;
  aoi: () => BBox | null;
  basemap: () => string;
  /** Display order, first topmost, with each layer's bytes when still held. */
  layers: () => {
    layer: SnapshotInput["layers"][number]["layer"];
    bytes: ArrayBuffer | undefined;
  }[];
  /** Newest first, as App keeps them. */
  runs: () => StoredRun[];
  jobs: () => StoredJobRef[];
  backend: () => string | null;
  /** The tool ids the catalogue validated for the current script. */
  tools: () => { id: string; catalogueVersion: string }[];
  /** #84: a project file from a newer build is open read-only. The autosaver
   *  asks this before writing, so a newer file's fields are never dropped by
   *  this build's save. */
  readOnly?: () => boolean;
}

/** Build the snapshot the saver would write right now, or `null` pre-boot. */
export function buildCurrentSnapshot(source: ProjectSource, now?: Date): ProjectSnapshot {
  return buildSnapshot({
    script: source.script(),
    sample: source.sample(),
    aoi: source.aoi(),
    basemap: source.basemap(),
    layers: source.layers(),
    runs: source.runs(),
    jobs: source.jobs(),
    tools: source.tools(),
    backend: source.backend(),
    ...(now !== undefined ? { now } : {}),
  });
}

/**
 * The page's one `Autosaver`: `schedule()` from every edit effect,
 * `flush()` on `visibilitychange`, `dispose()` on unmount.
 */
export function createProjectSaver(
  source: ProjectSource,
  onSaved?: (bytes: number) => void,
): Autosaver {
  return new Autosaver(
    () => {
      // Read-only (#84): the newer file's fields would be dropped by this
      // build's snapshot, so the saver writes nothing at all.
      if (source.readOnly?.() === true) return null;
      const snapshot = buildCurrentSnapshot(source);
      const blobs = new Map<string, ArrayBuffer>();
      for (const { layer, bytes } of source.layers()) {
        if (bytes !== undefined) blobs.set(`blobs/${layer.id}`, bytes);
      }
      return { snapshot, blobs };
    },
    (result) => {
      if (result !== null && !result.unchanged) onSaved?.(result.bytes);
    },
  );
}

/**
 * Append a finished run to the history and persist it out of band.
 *
 * Called from the run's terminal handler, where the outcome is known; the
 * write goes straight through `saveProject` with the layers the caller
 * passes, because a run record alone does not change layer bytes.
 */
export async function recordRun(
  source: ProjectSource,
  run: StoredRun,
  blobs: ReadonlyMap<string, ArrayBuffer>,
): Promise<void> {
  const snapshot = buildCurrentSnapshot({ ...source, runs: () => [run, ...source.runs()] });
  await saveProject(snapshot, blobs);
}
