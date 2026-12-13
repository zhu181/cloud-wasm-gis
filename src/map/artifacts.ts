// Artifacts: the named bytes a Run leaves behind (ADR-0019, issue #36).
//
// The main thread already receives everything here — a `layer` message carries
// the PNG/COG payload and its provenance Item; a `{ kind: "stac-items" }` log
// carries a search's Items. This registry is the one place that keeps those
// bytes addressable, keyed by Run and (for layers) by layer id. It never talks
// to the worker and never persists: a reload starts empty, like all Run state.

import type { MapLayer } from "./layers.ts";
import type { StacItem } from "../worker/protocol.ts";

export type ArtifactKind = "png" | "cog" | "stac-item" | "stac-items";

/** The one place a kind's filename, MIME type and label are defined. */
export interface ArtifactKindMeta {
  /** Filename extension, without the dot. */
  extension: "png" | "tif" | "json";
  mime: string;
  /** Human label for buttons and export sentences. */
  label: string;
}

export const ARTIFACT_KIND_META: Record<ArtifactKind, ArtifactKindMeta> = {
  png: { extension: "png", mime: "image/png", label: "PNG" },
  cog: { extension: "tif", mime: "image/tiff", label: "COG" },
  "stac-item": { extension: "json", mime: "application/geo+json", label: "STAC Item" },
  "stac-items": { extension: "json", mime: "application/geo+json", label: "STAC ItemCollection" },
};

/** Every kind, in the order tools and panels list them. */
export const ARTIFACT_KINDS = Object.keys(ARTIFACT_KIND_META) as ArtifactKind[];

/** What an agent sees: enough to choose an artifact, not the bytes themselves. */
export interface ArtifactDescriptor {
  /** The download filename without its extension. */
  name: string;
  kind: ArtifactKind;
  mime: string;
  /** Length in bytes. */
  bytes: number;
  layerId?: string;
}

/** A descriptor plus the bytes it names. */
export interface Artifact extends ArtifactDescriptor {
  runId: string;
  data: ArrayBuffer;
}

/** What `get_artifact` may ask for; `kind` disambiguates a raster and its Item. */
export interface ArtifactQuery {
  runId?: string;
  name: string;
  kind?: ArtifactKind;
}

export function artifactExtension(kind: ArtifactKind): "png" | "tif" | "json" {
  return ARTIFACT_KIND_META[kind].extension;
}

/** `<name>.<png|tif|json>` — the one filename rule for every export. */
export function artifactFileName(artifact: ArtifactDescriptor): string {
  return `${artifact.name}.${artifactExtension(artifact.kind)}`;
}

/**
 * The issue's filename alphabet: lowercase ASCII, `[a-z0-9._-]`, every other
 * run collapsed to one hyphen. A name that sanitises to nothing (or to dots)
 * falls back to `layer`, so a download is never a hidden file.
 */
export function sanitiseArtifactName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned === "" ? "layer" : cleaned;
}

/** `1.05 MiB` reads in the rail; small artifacts stay in KiB/B. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function encodeText(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function encodeJson(value: unknown): ArrayBuffer {
  return encodeText(JSON.stringify(value, null, 2));
}

/** The pinned STAC container (ADR-0019 §4): items are never re-shaped. */
export function itemCollectionJson(
  items: readonly StacItem[],
  matched: number,
  next?: string,
): string {
  return JSON.stringify(
    {
      type: "FeatureCollection",
      items,
      matched,
      ...(next === undefined ? {} : { next }),
    },
    null,
    2,
  );
}

/** Base64 for the agent tool. Chunked so a large artifact cannot blow the stack. */
export function toBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function descriptorOf(artifact: Artifact): ArtifactDescriptor {
  const descriptor: ArtifactDescriptor = {
    name: artifact.name,
    kind: artifact.kind,
    mime: artifact.mime,
    bytes: artifact.bytes,
  };
  if (artifact.layerId !== undefined) descriptor.layerId = artifact.layerId;
  return descriptor;
}

interface AddInput {
  runId: string;
  /** Unsanitised; the registry adds the run suffix and the collision counter. */
  baseName: string;
  kind: ArtifactKind;
  mime: string;
  data: ArrayBuffer;
  layerId?: string;
}

/**
 * The page's artifact store. Keyed by `${name}.${extension}` inside each Run,
 * so a PNG and its provenance Item may share `name` (their filenames differ)
 * while two layers called "NDVI" still collide and become `-2`, `-3`.
 */
export class ArtifactRegistry {
  private readonly runs = new Map<string, Map<string, Artifact>>();
  private readonly byLayer = new Map<string, Artifact[]>();
  /** The one search the Scenes panel currently shows. */
  private currentSearchRef: { runId: string; key: string } | null = null;

  add(input: AddInput): Artifact {
    const map = this.runMap(input.runId);
    const base = `${sanitiseArtifactName(input.baseName)}-${input.runId.slice(0, 8)}`;
    const name = allocateName(map, base, input.kind);
    const artifact: Artifact = {
      name,
      kind: input.kind,
      mime: input.mime,
      bytes: input.data.byteLength,
      runId: input.runId,
      data: input.data,
    };
    if (input.layerId !== undefined) artifact.layerId = input.layerId;
    map.set(`${name}.${artifactExtension(input.kind)}`, artifact);
    if (input.layerId !== undefined) {
      const list = this.byLayer.get(input.layerId) ?? [];
      list.push(artifact);
      this.byLayer.set(input.layerId, list);
    }
    return artifact;
  }

  /** Registers a layer's own bytes and, when present, its provenance Item. */
  addLayer(layer: MapLayer): Artifact[] {
    const artifacts = [
      this.add({
        runId: layer.runId,
        baseName: layer.name,
        kind: layer.kind,
        mime: ARTIFACT_KIND_META[layer.kind].mime,
        data: layer.bytes,
        layerId: layer.id,
      }),
    ];
    if (layer.item !== undefined) {
      artifacts.push(
        this.add({
          runId: layer.runId,
          baseName: layer.name,
          kind: "stac-item",
          mime: ARTIFACT_KIND_META["stac-item"].mime,
          data: encodeJson(layer.item),
          layerId: layer.id,
        }),
      );
    }
    return artifacts;
  }

  /** Replaces the Run's current search artifact (a panel shows one search). */
  setSearch(runId: string, items: readonly StacItem[], matched: number, next?: string): Artifact {
    // The panel shows one search at a time, even when the new one belongs to a
    // later Run; the old Run's descriptor would otherwise outlive its panel.
    this.clearSearch();
    const artifact = this.add({
      runId,
      baseName: "scenes",
      kind: "stac-items",
      mime: ARTIFACT_KIND_META["stac-items"].mime,
      data: encodeText(itemCollectionJson(items, matched, next)),
    });
    const key = `${artifact.name}.${artifactExtension(artifact.kind)}`;
    this.currentSearchRef = { runId, key };
    return artifact;
  }

  /** The Scenes panel was cleared (a new AOI): its old export is no longer current. */
  clearSearch(): void {
    const current = this.currentSearchRef;
    this.currentSearchRef = null;
    if (current === null) return;
    const map = this.runs.get(current.runId);
    map?.delete(current.key);
    if (map?.size === 0) this.runs.delete(current.runId);
  }

  /** The ItemCollection the Scenes panel is showing, if any. */
  currentSearch(): Artifact | undefined {
    const current = this.currentSearchRef;
    if (current === null) return undefined;
    return this.runs.get(current.runId)?.get(current.key);
  }

  get(runId: string | undefined, name: string, kind?: ArtifactKind): Artifact | undefined {
    const map = this.runs.get(runId ?? this.latestRunId() ?? "");
    if (map === undefined) return undefined;
    for (const artifact of map.values()) {
      if (artifact.name === name && (kind === undefined || artifact.kind === kind)) return artifact;
    }
    return undefined;
  }

  getLayer(layerId: string, kind: ArtifactKind): Artifact | undefined {
    return this.byLayer.get(layerId)?.find((artifact) => artifact.kind === kind);
  }

  forRun(runId: string): ArtifactDescriptor[] {
    return [...(this.runs.get(runId)?.values() ?? [])].map(descriptorOf);
  }

  latestRunId(): string | undefined {
    let latest: string | undefined;
    // A Run whose artifacts were all removed is not the "latest" anything: the
    // omitted-runId contract is "the most recent Run that registered an artifact".
    for (const [runId, map] of this.runs) if (map.size > 0) latest = runId;
    return latest;
  }

  /** A dropped layer's bytes and descriptors go with it. */
  removeLayer(layerId: string): void {
    this.byLayer.delete(layerId);
    for (const [runId, map] of this.runs) {
      for (const [key, artifact] of map) {
        if (artifact.layerId === layerId) map.delete(key);
      }
      if (map.size === 0) this.runs.delete(runId);
    }
  }

  private runMap(runId: string): Map<string, Artifact> {
    let map = this.runs.get(runId);
    if (map === undefined) {
      map = new Map();
      this.runs.set(runId, map);
    }
    return map;
  }
}

function allocateName(map: Map<string, Artifact>, base: string, kind: ArtifactKind): string {
  const extension = artifactExtension(kind);
  let name = base;
  let suffix = 1;
  while (map.has(`${name}.${extension}`)) {
    suffix += 1;
    name = `${base}-${suffix}`;
  }
  return name;
}
