// #83: the gallery's project files are real `.cwgp` files generated from
// src/gallery.ts. These tests pin the contract both ways: every example opens
// through the project reader, and the reader's view of the file matches what
// the gallery promises (script, basemap, empty-but-valid project state).

import { readFileSync, existsSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { GALLERY } from "../src/gallery.ts";
import { readProjectFile } from "../src/project/file.ts";
import { PROJECT_SCHEMA_VERSION } from "../src/project/schema.ts";

const dir = new URL("../public/examples/", import.meta.url);

describe("the example gallery (#83)", () => {
  it("has a generated .cwgp for every example in the catalogue", () => {
    for (const example of GALLERY) {
      expect(existsSync(new URL(`${example.id}.cwgp`, dir)), `${example.id}.cwgp missing`).toBe(
        true,
      );
    }
  });

  for (const example of GALLERY) {
    it(`${example.id} opens as a project whose script is the example's`, () => {
      // readProjectFile takes a Uint8Array (what File.arrayBuffer→Uint8Array
      // gives the app); fflate spins forever on a bare ArrayBuffer.
      const read = readProjectFile(
        new Uint8Array(readFileSync(new URL(`${example.id}.cwgp`, dir))),
      );
      if (!read.ok) throw new Error(`${example.id}: ${read.error}`);
      const { snapshot } = read.project;
      expect(snapshot.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
      expect(snapshot.script).toBe(example.script);
      expect(snapshot.view.basemap).toBe(example.basemap);
      // A gallery project has not run anything: no layers, no history. The
      // restore semantics have nothing to do, which is the honest state.
      expect(snapshot.layers).toEqual([]);
      expect(snapshot.runs).toEqual([]);
      expect(snapshot.aoi).toBeNull();
    });
  }

  it("scripts are self-describing: the first line says what the example does", () => {
    for (const example of GALLERY) {
      expect(example.script.startsWith("// "), example.id).toBe(true);
    }
  });
});
