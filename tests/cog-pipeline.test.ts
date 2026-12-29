// The custom COG render pipeline (docs/adr/0021): module selection and the
// pure helpers, tested without a GPU — the Playwright specs assert the pixels.
import { Photometric, SampleFormat } from "@cogeotiff/core";
import { describe, expect, it } from "vite-plus/test";
import {
  addAlphaChannelPreserving,
  buildCogModules,
  createCogTilePipeline,
} from "../src/map/cog-pipeline.ts";
import type { CogPipelineSource } from "../src/map/cog-pipeline.ts";
import type { Texture } from "@luma.gl/core";

const uint16Max = 65535;
const uint16NoData = 0;

function source(overrides?: {
  sampleFormat?: number;
  bitsPerSample?: number[];
  samplesPerPixel?: number;
  photometric?: number;
  colorInterp?: string[];
  nodata?: number | null;
  maskImage?: unknown;
  storedStats?: ReadonlyMap<number, { min: number | null; max: number | null }> | null;
}): CogPipelineSource {
  return {
    cachedPrimaryImageTags: {
      bitsPerSample: Uint16Array.from(overrides?.bitsPerSample ?? [32]),
      sampleFormat: Uint16Array.from([overrides?.sampleFormat ?? SampleFormat.Float]),
      samplesPerPixel: overrides?.samplesPerPixel ?? 1,
      photometric: overrides?.photometric ?? Photometric.MinIsBlack,
      colorMap: null,
      nodata: overrides?.nodata ?? null,
    },
    maskImage: overrides?.maskImage ?? null,
    colorInterp: overrides?.colorInterp ?? ["gray"],
    storedStats: overrides?.storedStats ?? null,
  };
}

const rescaleOf = (plan: ReturnType<typeof buildCogModules>) =>
  plan.modules.find((m) => m.module.name === "linearRescale")?.props;

describe("buildCogModules", () => {
  it("float source without stretch: texture, NaN nodata filter, gray", () => {
    const plan = buildCogModules(source());
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "black-is-zero",
    ]);
    expect(plan.float).toBe(true);
    // No nodata tag: a float source still filters NaN pixels.
    expect(plan.modules[1]!.props).toEqual({ value: Number.NaN });
  });

  it("explicit stretch inserts linearRescale with raw float min/max", () => {
    const plan = buildCogModules(source(), { min: 0, max: 255 });
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "linearRescale",
      "black-is-zero",
    ]);
    expect(plan.modules[2]!.props).toEqual({ rescaleMin: 0, rescaleMax: 255 });
  });

  it("a one-sided stretch is not a range: no rescale module", () => {
    const plan = buildCogModules(source(), { min: 2 });
    expect(plan.modules.map((m) => m.module.name)).not.toContain("linearRescale");
  });

  it("explicit nodata overrides the file tag and drives the filter", () => {
    const plan = buildCogModules(source({ nodata: -9999 }), { nodata: 5 });
    expect(plan.modules[1]!.props).toEqual({ value: 5 });
  });

  it("uint8 nodata and stretch scale to the unorm 0-1 range", () => {
    const plan = buildCogModules(
      source({ sampleFormat: SampleFormat.Uint, bitsPerSample: [8], nodata: 0 }),
      { min: 0, max: 11 },
    );
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "linearRescale",
      "black-is-zero",
    ]);
    expect(plan.modules[1]!.props).toEqual({ value: 0 });
    expect(plan.modules[2]!.props).toEqual({ rescaleMin: 0, rescaleMax: 11 / 255 });
  });

  it("stored band-1 stats insert linearRescale when no explicit range is given", () => {
    const plan = buildCogModules(
      source({
        sampleFormat: SampleFormat.Uint,
        bitsPerSample: [8],
        storedStats: new Map([[1, { min: 0, max: 11 }]]),
      }),
    );
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "linearRescale",
      "black-is-zero",
    ]);
    expect(rescaleOf(plan)).toEqual({ rescaleMin: 0, rescaleMax: 11 / 255 });
  });

  it("explicit min/max wins over stored stats", () => {
    const plan = buildCogModules(source({ storedStats: new Map([[1, { min: 0, max: 11 }]]) }), {
      min: 2,
      max: 8,
    });
    expect(rescaleOf(plan)).toEqual({ rescaleMin: 2, rescaleMax: 8 });
  });

  it("a one-sided explicit range falls through to stored stats", () => {
    const plan = buildCogModules(source({ storedStats: new Map([[1, { min: 1, max: 4 }]]) }), {
      min: 2,
    });
    expect(rescaleOf(plan)).toEqual({ rescaleMin: 1, rescaleMax: 4 });
  });

  it("unusable stored stats (flat or missing min/max) leave identity", () => {
    for (const stats of [
      new Map([[1, { min: 5, max: 5 }]]),
      new Map([[1, { min: null, max: 4 }]]),
      new Map([[1, { min: 1, max: null }]]),
      new Map([[2, { min: 0, max: 4 }]]),
    ]) {
      const plan = buildCogModules(source({ storedStats: stats }));
      expect(plan.modules.map((m) => m.module.name)).not.toContain("linearRescale");
    }
  });

  it("uint16 nodata scales by 65535; identity when no stretch is given", () => {
    const plan = buildCogModules(
      source({ sampleFormat: SampleFormat.Uint, bitsPerSample: [16], nodata: 0 }),
    );
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "black-is-zero",
    ]);
    // The tag nodata scales to the unorm range: 0/65535 stays 0.
    expect(plan.modules[1]!.props).toEqual({ value: uint16NoData / uint16Max });
  });

  it("uint32 samples take the float path: sampler2D cannot read uint textures", () => {
    const plan = buildCogModules(source({ sampleFormat: SampleFormat.Uint, bitsPerSample: [32] }));
    expect(plan.float).toBe(true);
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "black-is-zero",
    ]);
  });

  it("a GDAL mask adds mask-texture after the stretch", () => {
    const plan = buildCogModules(source({ maskImage: {} }), { min: 0, max: 255 });
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "linearRescale",
      "mask-texture",
      "black-is-zero",
    ]);
  });

  it("4-band RGB whose 4th band is not alpha draws opaque", () => {
    const plan = buildCogModules(
      source({
        samplesPerPixel: 4,
        photometric: Photometric.Rgb,
        colorInterp: ["red", "green", "blue", "undefined"],
      }),
    );
    expect(plan.modules.map((m) => m.module.name)).toContain("opaque");
  });

  it("2-band gray+alpha copies the second band into alpha", () => {
    const plan = buildCogModules(
      source({
        samplesPerPixel: 2,
        colorInterp: ["gray", "alpha"],
      }),
    );
    expect(plan.modules.map((m) => m.module.name)).toContain("gray-alpha");
  });

  it("MinIsWhite photometric inverts", () => {
    const plan = buildCogModules(source({ photometric: Photometric.MinIsWhite }));
    expect(plan.modules.map((m) => m.module.name)).toEqual([
      "create-texture-unorm",
      "nodata",
      "white-is-zero",
    ]);
  });
});

describe("addAlphaChannelPreserving", () => {
  it("expands 3 bands to 4, alpha = 1, keeping float precision", () => {
    const out = addAlphaChannelPreserving(Float32Array.of(1.1, 2.2, 3.3, 4.4, 5.5, 6.6), 2, 1);
    expect(out).toBeInstanceOf(Float32Array);
    expect([...out]).toEqual([...Float32Array.of(1.1, 2.2, 3.3, 1, 4.4, 5.5, 6.6, 1)]);
  });

  it("expands uint16 with a full-scale alpha", () => {
    const out = addAlphaChannelPreserving(Uint16Array.of(1, 2, 3, 4, 5, 6), 2, 1);
    expect([...out]).toEqual([1, 2, 3, 65535, 4, 5, 6, 65535]);
  });
});

describe("createCogTilePipeline", () => {
  it("renderTile resolves per-tile function props", () => {
    const pipeline = createCogTilePipeline(
      source({ maskImage: {} }),
      { min: 0, max: 1 },
      {
        created: 0,
        destroyed: 0,
      },
    );
    const texture = { destroy: () => {} } as unknown as Texture;
    const mask = { destroy: () => {} } as unknown as Texture;
    const result = pipeline.renderTile({
      width: 2,
      height: 2,
      byteLength: 16,
      texture,
      mask,
    });
    const props = result?.renderPipeline.map((m) => m.props ?? {});
    expect(props).toEqual([
      { textureName: texture },
      { value: Number.NaN },
      { rescaleMin: 0, rescaleMax: 1 },
      { maskTexture: mask },
      {},
    ]);
  });

  it("onTileUnload destroys the textures the tile created, and counts both sides", () => {
    const stats = { created: 0, destroyed: 0 };
    const pipeline = createCogTilePipeline(source(), undefined, stats);
    const destroyed: string[] = [];
    const data = {
      width: 2,
      height: 2,
      byteLength: 16,
      texture: { destroy: () => void destroyed.push("texture") } as unknown as Texture,
      mask: { destroy: () => void destroyed.push("mask") } as unknown as Texture,
    };
    stats.created = 1;
    pipeline.onTileUnload({ content: data });
    expect(destroyed).toEqual(["texture", "mask"]);
    expect(stats).toEqual({ created: 1, destroyed: 1 });
    // A failed tile has no content: nothing to destroy, no throw.
    expect(() => pipeline.onTileUnload({ content: null })).not.toThrow();
  });
});
