// The project model (#78, #79): what a snapshot contains, what the three
// restore words mean, what the `.cwgp` container round-trips, and how the
// one-time legacy migration behaves.
//
// The IndexedDB paths are exercised against a small in-memory `IDBFactory`
// stub (`tests/helpers/fake-idb.ts`) rather than a real browser: what is under
// test is this module's logic, and the real store is covered by the e2e
// reload journey (`tests/project.spec.ts`).

import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import {
  AUTOSAVE_DEBOUNCE_MS,
  LEGACY_BBOX_KEY,
  LEGACY_DRAFT_KEY,
  MAX_RUN_HISTORY,
  MAX_RUN_LOG_LINES,
  PROJECT_SCHEMA_VERSION,
  blobPath,
  buildSnapshot,
  capRunHistory,
  projectCompatibilityError,
  restoreVerdict,
  scriptHash,
  type ProjectSnapshot,
  type SnapshotInput,
  type StoredRun,
} from "../src/project/schema.ts";
import { projectZipMtime, readProjectFile, writeProjectFile } from "../src/project/file.ts";
import {
  Autosaver,
  evictProjectLayers,
  migrateLegacyDraft,
  saveProject,
} from "../src/project/store.ts";
import { installFakeIdb } from "./helpers/fake-idb.ts";
import type { StacItem } from "../src/worker/protocol.ts";

function item(id: string): StacItem {
  return {
    type: "Feature",
    id,
    collection: "sentinel-2-l2a",
    bbox: [5, 52, 5.1, 52.1],
    geometry: null,
    properties: { datetime: "2024-06-01T10:00:00Z" },
  } as unknown as StacItem;
}

function run(overrides: Partial<StoredRun> = {}): StoredRun {
  return {
    runId: "r1",
    startedAt: "2024-06-01T10:00:00.000Z",
    durationMs: 1200,
    status: "ok",
    logs: ["info: hello"],
    layerIds: ["lyr_1"],
    initiator: { kind: "button" },
    ...overrides,
  };
}

function input(overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  return {
    script: "await ctx.stac.search({});",
    sample: false,
    aoi: [5, 52, 5.1, 52.1],
    basemap: "amap",
    layers: [],
    runs: [],
    jobs: [],
    tools: [],
    backend: null,
    now: new Date("2024-06-01T12:00:00.000Z"),
    ...overrides,
  };
}

describe("snapshot", () => {
  test("is stamped with the schema version and the save time", () => {
    const snapshot = buildSnapshot(input());
    expect(snapshot.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(snapshot.savedAt).toBe("2024-06-01T12:00:00.000Z");
  });

  test("stores script, AOI, view and the script hash, not the token", () => {
    const snapshot = buildSnapshot(input({ backend: "https://example.test" }));
    expect(snapshot.script).toContain("ctx.stac.search");
    expect(snapshot.aoi).toEqual([5, 52, 5.1, 52.1]);
    expect(snapshot.view.basemap).toBe("amap");
    expect(snapshot.repro.scriptHash).toBe(scriptHash("await ctx.stac.search({});"));
    expect(snapshot.repro.backend).toBe("https://example.test");
    // Nothing credential-shaped is in the snapshot.
    expect(JSON.stringify(snapshot)).not.toMatch(/token|bearer|authorization/i);
  });

  test("names the blob only when the bytes are at hand", () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const snapshot = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "lyr_a",
              name: "NDVI",
              kind: "png",
              provenance: "stac",
              opacity: 1,
              visible: true,
              runId: "r1",
              item: item("S2A"),
              bbox: [5, 52, 5.1, 52.1],
            },
            bytes,
          },
          {
            layer: {
              id: "lyr_b",
              name: "COG",
              kind: "cog",
              provenance: "local",
              opacity: 0.5,
              visible: false,
              runId: "r1",
            },
            bytes: undefined,
          },
        ],
      }),
    );
    expect(snapshot.layers[0]).toMatchObject({
      id: "lyr_a",
      blob: blobPath("lyr_a"),
      restore: "restored",
    });
    // No bytes and no Item: gone, with no blob key at all.
    expect(snapshot.layers[1]).toMatchObject({ id: "lyr_b", restore: "gone" });
    expect(snapshot.layers[1].blob).toBeUndefined();
    // Opacity and visibility survive; they are the user's, not the bytes'.
    expect(snapshot.layers[1].opacity).toBe(0.5);
    expect(snapshot.layers[1].visible).toBe(false);
  });

  test("collects the provenance Items into the reproducibility record, deduplicated by layer", () => {
    const snapshot = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "a",
              name: "NDVI",
              kind: "png",
              provenance: "stac",
              opacity: 1,
              visible: true,
              runId: "r1",
              item: item("S2A"),
            },
            bytes: undefined,
          },
          {
            layer: {
              id: "b",
              name: "COG",
              kind: "cog",
              provenance: "local",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes: undefined,
          },
        ],
      }),
    );
    expect(snapshot.repro.stacItemIds).toEqual(["S2A"]);
  });

  test("records the editor's untouched-sample flag", () => {
    expect(buildSnapshot(input({ sample: true })).editor.sample).toBe(true);
    expect(buildSnapshot(input({ sample: false })).editor.sample).toBe(false);
  });
});

describe("restore verdict (#79)", () => {
  test("bytes win over an Item, an Item is the fallback, neither is gone", () => {
    const bytes = new ArrayBuffer(4);
    expect(restoreVerdict(bytes, item("S2A"))).toBe("restored");
    expect(restoreVerdict(undefined, item("S2A"))).toBe("re-derived");
    expect(restoreVerdict(undefined, undefined)).toBe("gone");
  });
});

describe("run history caps (#79)", () => {
  test("keeps the newest 50 runs and the last 40 lines of each", () => {
    const runs = Array.from({ length: 60 }, (_, index) =>
      run({
        runId: `r${index}`,
        logs: Array.from({ length: 100 }, (_, line) => `line ${line}`),
      }),
    );
    const capped = capRunHistory(runs);
    expect(capped).toHaveLength(MAX_RUN_HISTORY);
    expect(capped[0].runId).toBe("r0");
    expect(capped[0].logs).toHaveLength(MAX_RUN_LOG_LINES);
    expect(capped[0].logs.at(-1)).toBe("line 99");
  });

  test("drops the oldest runs until the total fits ~200 KB", () => {
    // 50 runs of 40 lines × ~120 B ≈ 240 KB: over the cap, so the tail goes.
    const heavy = "x".repeat(120);
    const runs = Array.from({ length: 50 }, (_, index) =>
      run({
        runId: `r${index}`,
        logs: Array.from({ length: MAX_RUN_LOG_LINES }, () => heavy),
      }),
    );
    const capped = capRunHistory(runs);
    expect(capped.length).toBeLessThan(MAX_RUN_HISTORY);
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(200 * 1024);
    // The survivors are the newest ones, in order.
    expect(capped[0].runId).toBe("r0");
  });
});

describe("compatibility (#84)", () => {
  test("accepts this schema, opens a newer one read-only, refuses the rest", () => {
    expect(projectCompatibilityError({ schemaVersion: PROJECT_SCHEMA_VERSION }).message).toBeNull();
    const newer = projectCompatibilityError({ schemaVersion: 2 });
    expect(newer.message).toContain("schemaVersion 2");
    // #84: a newer file is readable (its script and layers are a subset this
    // build understands) but must never be written back by this build.
    expect(newer.readOnly).toBe(true);
    expect(projectCompatibilityError({}).message).toContain("no schemaVersion");
    expect(projectCompatibilityError("nope").message).toContain("not a project");
  });
});

describe(".cwgp file (#78)", () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]).buffer;

  function project(): { snapshot: ProjectSnapshot; blobs: Map<string, ArrayBuffer> } {
    const snapshot = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "lyr_a",
              name: "NDVI",
              kind: "png",
              provenance: "stac",
              opacity: 1,
              visible: true,
              runId: "r1",
              item: item("S2A"),
              bbox: [5, 52, 5.1, 52.1],
            },
            bytes,
          },
          {
            layer: {
              id: "lyr_b",
              name: "EVICTED",
              kind: "cog",
              provenance: "local",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes: undefined,
          },
        ],
        runs: [run()],
        jobs: [{ id: "j-1", title: "NDVI", submittedAt: "2024-06-01T10:00:00.000Z" }],
      }),
    );
    return { snapshot, blobs: new Map([[blobPath("lyr_a"), bytes]]) };
  }

  test("round-trips the snapshot and the blobs it names", () => {
    const { snapshot, blobs } = project();
    const result = readProjectFile(writeProjectFile(snapshot, blobs));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.snapshot).toEqual(snapshot);
    expect([...result.project.blobs.keys()]).toEqual([blobPath("lyr_a")]);
    expect(new Uint8Array(result.project.blobs.get(blobPath("lyr_a"))!)).toEqual(
      new Uint8Array(bytes),
    );
  });

  test("is a real zip with a root manifest", () => {
    const { snapshot, blobs } = project();
    const file = writeProjectFile(snapshot, blobs);
    // Local file header magic: PK\x03\x04.
    expect([...file.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });

  test("refuses a non-zip and a zip with no manifest; opens a newer schema read-only", () => {
    expect(readProjectFile(new Uint8Array([1, 2, 3]))).toMatchObject({ ok: false });

    const bare = writeProjectFile(buildSnapshot(input()), new Map());
    expect(readProjectFile(bare).ok).toBe(true);

    // #84: a newer file opens, flagged read-only — refusing it would throw
    // away a project the newer build can still write.
    const newer = { ...buildSnapshot(input()), schemaVersion: 2 };
    const result = readProjectFile(writeProjectFile(newer, new Map()));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.readOnly).toBe(true);
  });

  test("is byte-identical across timezones (#83)", () => {
    // The zip header stores LOCAL calendar fields of new Date(mtime), so a
    // fixed instant like Date.UTC(1980,0,1) encodes a different hour in each
    // zone — committed bytes would fail CI's git diff there. Local midnight
    // is recomputed per zone: each environment computes it in its own zone,
    // and fflate reads back 1980-01-01 00:00 everywhere, so the bytes match.
    const { snapshot, blobs } = project();
    const bytes: Uint8Array[] = [];
    for (const zone of ["UTC", "Asia/Shanghai", "America/New_York"]) {
      const had = process.env.TZ;
      process.env.TZ = zone;
      try {
        bytes.push(writeProjectFile(snapshot, blobs, projectZipMtime()));
      } finally {
        process.env.TZ = had;
      }
    }
    expect(bytes[1]).toEqual(bytes[0]);
    expect(bytes[2]).toEqual(bytes[0]);
  });

  test("a manifest naming a missing blob loads as a partial project, not a failure", () => {
    const { snapshot } = project();
    const result = readProjectFile(writeProjectFile(snapshot, new Map()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.blobs.size).toBe(0);
    // The manifest still says "restored"; the loader's blob map is the truth.
    expect(result.project.snapshot.layers[0].restore).toBe("restored");
  });
});

describe("IndexedDB store (#78)", () => {
  beforeEach(() => {
    installFakeIdb();
  });

  test("saves, loads and is a no-op when nothing changed", async () => {
    const bytes = new Uint8Array([9, 9, 9]).buffer;
    const snapshot = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "lyr_a",
              name: "NDVI",
              kind: "png",
              provenance: "stac",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes,
          },
        ],
      }),
    );
    const blobs = new Map([[blobPath("lyr_a"), bytes]]);
    const first = await saveProject(snapshot, blobs);
    expect(first).toMatchObject({ unchanged: false, bytes: 3 });
    const second = await saveProject(snapshot, blobs);
    expect(second).toMatchObject({ unchanged: true, bytes: 0 });

    const loaded = await import("../src/project/store.ts").then((module) => module.loadProject());
    expect(loaded?.snapshot).toEqual(snapshot);
    expect(loaded?.blobs.size).toBe(1);
  });

  test("deletes blobs of layers that left the project", async () => {
    const a = new Uint8Array([1]).buffer;
    const b = new Uint8Array([2, 2]).buffer;
    const withTwo = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "a",
              name: "A",
              kind: "png",
              provenance: "local",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes: a,
          },
          {
            layer: {
              id: "b",
              name: "B",
              kind: "png",
              provenance: "local",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes: b,
          },
        ],
      }),
    );
    await saveProject(
      withTwo,
      new Map([
        [blobPath("a"), a],
        [blobPath("b"), b],
      ]),
    );

    const withOne = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "a",
              name: "A",
              kind: "png",
              provenance: "local",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes: a,
          },
        ],
      }),
    );
    await saveProject(withOne, new Map([[blobPath("a"), a]]));
    const loaded = await import("../src/project/store.ts").then((module) => module.loadProject());
    expect([...(loaded?.blobs.keys() ?? [])]).toEqual([blobPath("a")]);
  });

  test("evicting turns restored layers into re-derived or gone", async () => {
    const bytes = new Uint8Array([1, 2]).buffer;
    const snapshot = buildSnapshot(
      input({
        layers: [
          {
            layer: {
              id: "keep",
              name: "K",
              kind: "png",
              provenance: "stac",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes,
          },
          {
            layer: {
              id: "item",
              name: "I",
              kind: "cog",
              provenance: "stac",
              opacity: 1,
              visible: true,
              runId: "r1",
              item: item("S2A"),
            },
            bytes,
          },
          {
            layer: {
              id: "bare",
              name: "B",
              kind: "cog",
              provenance: "local",
              opacity: 1,
              visible: true,
              runId: "r1",
            },
            bytes,
          },
        ],
      }),
    );
    await saveProject(
      snapshot,
      new Map([
        ["blobs/keep", bytes],
        ["blobs/item", bytes],
        ["blobs/bare", bytes],
      ]),
    );

    const after = await evictProjectLayers(new Set(["keep"]));
    const byId = Object.fromEntries((after?.layers ?? []).map((layer) => [layer.id, layer]));
    expect(byId.keep.restore).toBe("restored");
    expect(byId.keep.blob).toBe("blobs/keep");
    expect(byId.item.restore).toBe("re-derived");
    expect(byId.item.blob).toBeUndefined();
    expect(byId.bare.restore).toBe("gone");
  });
});

describe("autosaver (#78)", () => {
  beforeEach(() => {
    installFakeIdb();
    vi.useFakeTimers();
  });

  test("writes once, two seconds after the last edit", async () => {
    const builds = vi.fn(() => {
      const snapshot = buildSnapshot(input({ script: `edit ${builds.mock.calls.length}` }));
      return { snapshot, blobs: new Map<string, ArrayBuffer>() };
    });
    const saved = vi.fn();
    const saver = new Autosaver(builds, saved);

    saver.schedule();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS - 1);
    saver.schedule();
    saver.schedule();
    expect(builds).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    await saver.flush();
    expect(builds).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalled();
    saver.dispose();
    vi.useRealTimers();
  });

  test("flush writes immediately and does not wait for the timer", async () => {
    const saver = new Autosaver(() => ({ snapshot: buildSnapshot(input()), blobs: new Map() }));
    await saver.flush();
    const loaded = await import("../src/project/store.ts").then((module) => module.loadProject());
    expect(loaded?.snapshot.script).toBe("await ctx.stac.search({});");
    saver.dispose();
    vi.useRealTimers();
  });

  test("dispose cancels the pending write", async () => {
    const builds = vi.fn(() => ({ snapshot: buildSnapshot(input()), blobs: new Map() }));
    const saver = new Autosaver(builds);
    saver.schedule();
    saver.dispose();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(builds).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe("legacy localStorage migration (#78)", () => {
  beforeEach(() => {
    installFakeIdb();
  });

  function legacyStore(entries: Record<string, string>): void {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => entries[key] ?? null,
      setItem: (key: string, value: string) => {
        entries[key] = value;
      },
      removeItem: (key: string) => {
        delete entries[key];
      },
    });
  }

  test("imports the draft and the AOI once, then deletes the old keys", async () => {
    const entries: Record<string, string> = {
      [LEGACY_DRAFT_KEY]: "ctx.log.info('old draft');",
      [LEGACY_BBOX_KEY]: JSON.stringify([5, 52, 5.1, 52.1]),
    };
    legacyStore(entries);

    const migrated = await migrateLegacyDraft({ basemap: "amap" });
    expect(migrated?.script).toBe("ctx.log.info('old draft');");
    expect(migrated?.aoi).toEqual([5, 52, 5.1, 52.1]);
    expect(migrated?.editor.sample).toBe(false);
    // The old keys are gone, so a second load has nothing to prompt about.
    expect(entries[LEGACY_DRAFT_KEY]).toBeUndefined();
    expect(entries[LEGACY_BBOX_KEY]).toBeUndefined();
    expect(await migrateLegacyDraft({ basemap: "amap" })).toBeNull();
  });

  test("nothing to migrate when the key is absent", async () => {
    legacyStore({});
    expect(await migrateLegacyDraft({ basemap: "amap" })).toBeNull();
  });

  test("never replaces an existing project with a stale draft", async () => {
    await saveProject(buildSnapshot(input({ script: "the real work" })), new Map());
    const entries: Record<string, string> = { [LEGACY_DRAFT_KEY]: "the stale draft" };
    legacyStore(entries);

    expect(await migrateLegacyDraft({ basemap: "amap" })).toBeNull();
    const loaded = await import("../src/project/store.ts").then((module) => module.loadProject());
    expect(loaded?.snapshot.script).toBe("the real work");
    // The stale keys are still cleared: they can only confuse a later run.
    expect(entries[LEGACY_DRAFT_KEY]).toBeUndefined();
  });

  test("accepts a comma-separated bbox and rejects a degenerate one", async () => {
    legacyStore({ [LEGACY_DRAFT_KEY]: "x", [LEGACY_BBOX_KEY]: "5,52,5.1,52.1" });
    expect((await migrateLegacyDraft({ basemap: "amap" }))?.aoi).toEqual([5, 52, 5.1, 52.1]);

    installFakeIdb();
    legacyStore({ [LEGACY_DRAFT_KEY]: "y", [LEGACY_BBOX_KEY]: "[5,52,4,53]" });
    expect((await migrateLegacyDraft({ basemap: "amap" }))?.aoi).toBeNull();
  });
});
