// Generates public/examples/*.cwgp — the in-app example gallery's project
// files (#83) — from the scripts in src/gallery.ts, using the project
// format's real writers (src/project/schema.ts, src/project/file.ts): the
// same buildSnapshot/writeProjectFile the Export button uses, so a gallery
// file is exactly what a user's exported file is, byte-for-byte in shape.
//
// The examples are delivered as project files, not copy-paste snippets, by
// decision: opening one exercises the project reader, the restore semantics
// and the editor in one move, and a gallery that cannot be opened fails
// loudly in CI instead of drifting in a README.
//
// Run from pretest/prebuild (package.json). Idempotent; skipped when every
// file is newer than src/gallery.ts, so a rebuild does not churn the zips
// (their timestamps live inside the manifest, and a changed savedAt would
// dirty the build for nothing).
//
//   node scripts/generate-examples.mjs [--force]

import { stat, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public", "examples");

const { GALLERY } = await import(new URL("../src/gallery.ts", import.meta.url));
const { buildSnapshot, PROJECT_SCHEMA_VERSION } = await import(
  new URL("../src/project/schema.ts", import.meta.url)
);
const { writeProjectFile, projectZipMtime } = await import(
  new URL("../src/project/file.ts", import.meta.url)
);

const force = process.argv.includes("--force");

async function main() {
  if (!force) {
    // Skip when gallery.ts is older than every generated file: the zips carry
    // a savedAt timestamp, so regenerating on every build would rewrite four
    // files (and the git tree) for no change.
    const galleryStat = await stat(join(root, "src", "gallery.ts")).catch(() => null);
    if (galleryStat !== null) {
      const all = await Promise.all(
        GALLERY.map((example) => stat(join(outDir, `${example.id}.cwgp`)).catch(() => null)),
      );
      if (all.every((fileStat) => fileStat !== null && fileStat.mtimeMs > galleryStat.mtimeMs)) {
        return;
      }
    }
  }

  await mkdir(outDir, { recursive: true });

  for (const example of GALLERY) {
    // A gallery project is the script and nothing else: no layers (nothing
    // has run), no run history, no jobs — the AOI is empty because the map
    // has not been drawn yet. The reader accepts all of that; #79's restore
    // semantics simply have nothing to restore, which is the honest state.
    const snapshot = buildSnapshot({
      script: example.script,
      sample: false,
      aoi: null,
      basemap: example.basemap,
      layers: [],
      runs: [],
      jobs: [],
      tools: [],
      backend: null,
      now: new Date("2026-01-01T00:00:00Z"), // stable: only real edits change the file
    });
    if (snapshot.schemaVersion !== PROJECT_SCHEMA_VERSION) {
      throw new Error(
        `schemaVersion moved to ${snapshot.schemaVersion}: regenerate with the new writer`,
      );
    }
    // A fixed zip mtime keeps the bytes stable across runs, so CI can
    // `git diff --exit-code` them. projectZipMtime() is local midnight of the
    // DOS epoch — a zip header stores local calendar fields, so a fixed
    // instant would encode a different hour in each timezone (#83).
    const bytes = writeProjectFile(snapshot, new Map(), projectZipMtime());
    const target = join(outDir, `${example.id}.cwgp`);
    await writeFile(target, bytes);
    console.log(`generated ${target} (${bytes.byteLength} bytes)`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
