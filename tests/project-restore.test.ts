import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { installFakeIdb } from "./helpers/fake-idb.ts";
import { clearProject, saveProject } from "../src/project/store.ts";
import { buildSnapshot } from "../src/project/schema.ts";
import { createProjectSaver, restoreProject, type ProjectSource } from "../src/project/restore.ts";

vi.mock("../src/editor/sample.ts", () => ({
  SAMPLE_SCRIPT: "the sample",
}));

function source(overrides: Partial<ProjectSource> = {}): ProjectSource {
  return {
    script: () => "let x = 1;",
    sample: () => false,
    aoi: () => null,
    basemap: () => "amap",
    layers: () => [],
    runs: () => [],
    jobs: () => [],
    backend: () => null,
    tools: () => [],
    ...overrides,
  };
}

beforeEach(() => {
  installFakeIdb();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await clearProject();
});

describe("boot restore (#78)", () => {
  test("returns null on a fresh browser and still runs the migration", async () => {
    expect(await restoreProject("amap")).toBeNull();
  });

  test("hands back script, AOI, basemap, runs and restored layer bytes", async () => {
    const bytes = new TextEncoder().encode("png-bytes").buffer as ArrayBuffer;
    const snapshot = buildSnapshot({
      script: "kept work",
      sample: false,
      aoi: [1, 2, 3, 4],
      basemap: "dark",
      layers: [
        {
          layer: {
            id: "layer-1",
            name: "NDVI",
            kind: "png",
            provenance: "local",
            opacity: 1,
            visible: true,
            runId: "run-1",
          },
          bytes,
        },
      ],
      runs: [],
      jobs: [],
      tools: [],
      backend: null,
    });
    await saveProject(snapshot, new Map([["blobs/layer-1", bytes]]));
    const restored = await restoreProject("amap");
    expect(restored).not.toBeNull();
    expect(restored?.script).toBe("kept work");
    expect(restored?.aoi).toEqual([1, 2, 3, 4]);
    expect(restored?.basemap).toBe("dark");
    expect(restored?.layers).toHaveLength(1);
    expect(restored?.layers[0].layer.restore).toBe("restored");
    expect(restored?.layers[0].bytes).toEqual(bytes);
  });

  test("a layer whose bytes did not survive comes back as a descriptor", async () => {
    const snapshot = buildSnapshot({
      script: "kept work",
      sample: false,
      aoi: null,
      basemap: "amap",
      layers: [
        {
          layer: {
            id: "layer-2",
            name: "gone layer",
            kind: "png",
            provenance: "stac",
            opacity: 1,
            visible: true,
            runId: "run-1",
            item: { id: "item-1", properties: {} } as never,
          },
          bytes: undefined,
        },
      ],
      runs: [],
      jobs: [],
      tools: [],
      backend: null,
    });
    await saveProject(snapshot, new Map());
    const restored = await restoreProject("amap");
    expect(restored?.layers[0].bytes).toBeUndefined();
    expect(restored?.layers[0].layer.restore).toBe("re-derived");
  });
});

describe("the page's autosaver (#78)", () => {
  test("flush writes the source's current state", async () => {
    let text = "before";
    const saver = createProjectSaver(source({ script: () => text }));
    text = "after";
    await saver.flush();
    const restored = await restoreProject("amap");
    expect(restored?.script).toBe("after");
    saver.dispose();
  });

  test("a second flush with nothing changed since the last write does not write", async () => {
    // `saveProject` is a direct ESM binding, so the proof is the stored
    // `savedAt`: a second flush that wrote would move it (it is built at
    // flush time), and only an explicit `schedule()` may move it.
    const saver = createProjectSaver(source());
    await saver.flush();
    const { loadProject } = await import("../src/project/store.ts");
    const after1 = await loadProject();
    await saver.flush();
    const after2 = await loadProject();
    expect(after2?.snapshot.savedAt).toBe(after1?.snapshot.savedAt);
    saver.schedule();
    await saver.flush();
    const after3 = await loadProject();
    expect(after3?.snapshot.savedAt).not.toBe(after1?.snapshot.savedAt);
    saver.dispose();
  });
});
