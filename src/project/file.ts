/**
 * The `.cwgp` container: a zip of `manifest.json` plus `blobs/<layerId>`
 * entries (#78).
 *
 * Why a zip and not a JSON with base64: a project's weight is its layer bytes
 * (a COG is MiB), and base64 inflates them by a third while JSON.stringify has
 * to hold the whole string in memory at once. `fflate`'s `zipSync` streams each
 * blob through deflate into a real zip, which also means an import can be
 * inspected with any unzip tool — a property worth more than a few KiB.
 *
 * `fflate` is a direct dependency because of this file (it was already in the
 * tree transitively through loaders.gl, and ADR-0016's override pins it).
 */

import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import {
  MANIFEST_ENTRY,
  blobPath,
  projectCompatibilityError,
  type LoadedProject,
  type ProjectSnapshot,
} from "./schema.ts";

/** The zip mtime for a file whose bytes must not change between runs.
 *
 * A zip header stores the **local** calendar fields of `new Date(mtime)` —
 * `getFullYear`, `getMonth`, `getDate`, `getHours` (see fflate's `wzh`) — not
 * an instant. So a fixed instant like `Date.UTC(1980, 0, 1)` does *not* pin the
 * header: it encodes 08:00 at UTC+8 and 00:00 at UTC, which is exactly how the
 * committed gallery files came to differ from CI's regenerated ones (#83), and
 * west of UTC it rolls back to 1979 and makes fflate throw
 * `date not in range 1980-2099`.
 *
 * This value is *local* midnight of the zip DOS epoch, so fflate reads back
 * 1980-01-01 00:00 in every timezone and the bytes are identical everywhere.
 * 1980-01-01 is the earliest a zip header can express.
 *
 * A function, not a module-scope `const`: each caller invokes it in the zone
 * that will actually read the file back, so the "local midnight" it returns is
 * the one for that zone. (An exported `const` evaluated once at import time
 * would bake in the importing module's zone.)
 */
export function projectZipMtime(): number {
  return new Date(1980, 0, 1).getTime();
}

/** Zip the snapshot and its blobs into the bytes of a `.cwgp` file.
 *
 * `mtime` (milliseconds since the epoch — fflate passes it to `new Date()` —
 * default now) is passed to fflate so a
 * generated file can be byte-identical across runs: the gallery's committed
 * `.cwgp`s are compared with `git diff` in CI (#83), and a zip header that
 * carries `Date.now()` would dirty the tree on every regeneration. Pass
 * `projectZipMtime()` for that; a raw instant is not timezone-independent. */
export function writeProjectFile(
  snapshot: ProjectSnapshot,
  blobs: ReadonlyMap<string, ArrayBuffer>,
  mtime?: number,
): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    [MANIFEST_ENTRY]: strToU8(JSON.stringify(snapshot, null, 2)),
  };
  // Only the layers the snapshot says it kept — a stray map entry would make
  // the file lie about its own manifest.
  for (const layer of snapshot.layers) {
    if (layer.blob === undefined) continue;
    const bytes = blobs.get(blobPath(layer.id));
    if (bytes !== undefined) entries[layer.blob] = new Uint8Array(bytes);
  }
  // Level 6: deflate the PNGs and JSON, and COGs too (a COG is already
  // compressed internally, so this mostly costs a pass and saves little; the
  // time is bounded by the file, not by a per-entry policy worth its code).
  return zipSync(entries, mtime === undefined ? { level: 6 } : { level: 6, mtime });
}

export type ReadProjectResult =
  | { ok: true; project: LoadedProject; readOnly: boolean }
  | { ok: false; error: string };

/**
 * Read a `.cwgp` file.
 *
 * Every failure is a sentence a human can act on: not a zip, no manifest, a
 * schemaVersion this build does not read, or a blob the manifest names but the
 * file does not carry (that last one is a *partial* project — its layers
 * restore as `re-derived`/`gone`, which is #79's semantics, not an error).
 */
export function readProjectFile(bytes: Uint8Array): ReadProjectResult {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch {
    return { ok: false, error: "this file is not a zip archive — is it a .cwgp file?" };
  }
  const manifestBytes = entries[MANIFEST_ENTRY];
  if (manifestBytes === undefined) {
    return { ok: false, error: `this project has no ${MANIFEST_ENTRY} at its root` };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(strFromU8(manifestBytes));
  } catch {
    return { ok: false, error: `this project's ${MANIFEST_ENTRY} is not valid JSON` };
  }
  const compatibility = projectCompatibilityError(manifest);
  if (compatibility.message !== null && !compatibility.readOnly) {
    return { ok: false, error: compatibility.message };
  }
  const snapshot = manifest as ProjectSnapshot;

  const blobs = new Map<string, ArrayBuffer>();
  for (const layer of snapshot.layers) {
    if (layer.blob === undefined) continue;
    const data = entries[layer.blob];
    if (data === undefined) continue; // #79: a descriptor, not a failure
    // `zipSync`'s output views share the decompression buffer; copy so a
    // layer's bytes stay valid once `entries` is collected.
    blobs.set(blobPath(layer.id), data.slice().buffer);
  }
  // #84: a file from a newer build opens, with `readOnly` set, so the page can
  // refuse to autosave it over. The snapshot's own fields are what this build
  // understands; anything it did not understand was ignored on parse.
  return { ok: true, project: { snapshot, blobs }, readOnly: compatibility.readOnly };
}

/** `3.2 MiB` for the import dialog; local so this module stays dependency-free. */
export function describeProject(snapshot: ProjectSnapshot): string {
  const kept = snapshot.layers.filter((layer) => layer.restore === "restored").length;
  const derived = snapshot.layers.filter((layer) => layer.restore === "re-derived").length;
  const gone = snapshot.layers.length - kept - derived;
  const parts = [`${snapshot.layers.length} layer${snapshot.layers.length === 1 ? "" : "s"}`];
  if (kept > 0) parts.push(`${kept} restored`);
  if (derived > 0) parts.push(`${derived} re-derived on demand`);
  if (gone > 0) parts.push(`${gone} gone`);
  return `${parts.join(", ")} · ${snapshot.runs.length} run${snapshot.runs.length === 1 ? "" : "s"} · saved ${snapshot.savedAt.slice(0, 16).replace("T", " ")}`;
}
