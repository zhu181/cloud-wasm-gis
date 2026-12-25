// The Tool passthrough adapter (#76): every one of the catalogue's 1066 tools
// reachable as `ctx.tool("<id>", { ... })`, with the manifest as the contract.
//
// Three rules keep the surface honest:
//
// 1. Strict params. A key that is not a manifest param is rejected, an enum
//    value outside its options is rejected, and nothing is coerced — a string
//    where the manifest says integer is an error, not a silent "5". The
//    research behind #76 found 421 of 428 raster tools return `exitCode: 0,
//    files: {}` when `--output` is omitted, and the argv grammar is per-tool
//    and unvalidated; strict params are what make "worked" and "produced
//    nothing" distinguishable.
// 2. Caps per run. 50 produced files, 256 MiB of harvested bytes, and 64 KiB
//    of merged stdout with an explicit truncation line — a runaway tool fails
//    loudly instead of filling the tab's memory.
// 3. Provenance. Every item carries the tool id, the catalogue (manifest)
//    version, a hash of the script that called it, and the ids of the items
//    whose bytes the run read.

import type { CatalogueEntry, CatalogueParam } from "../../generated/tool-catalogue.ts";
import { TOOL_CATALOGUE, TOOL_CATALOGUE_VERSION } from "../../generated/tool-catalogue.ts";
import { CtxError } from "./errors.ts";

export const MAX_ARTIFACTS_PER_RUN = 50;
export const MAX_OUTPUT_BYTES_PER_RUN = 256 * 1024 * 1024;
export const MAX_STDOUT_BYTES = 64 * 1024;

const BY_ID: ReadonlyMap<string, CatalogueEntry> = new Map(
  TOOL_CATALOGUE.map((entry) => [entry.id, entry]),
);

export function catalogueEntry(id: string): CatalogueEntry | undefined {
  return BY_ID.get(id);
}

export function catalogueIds(): string[] {
  return TOOL_CATALOGUE.map((entry) => entry.id);
}

/** The manifest version a run's items cite. */
export const MANIFEST_VERSION = TOOL_CATALOGUE_VERSION;

/** File extension for a param the manifest declares as an input, so the bytes
 *  land in /work with a name the guest's reader recognises. Also used for the
 *  injected output path: a summary report is .json/.csv, a raster is .tif. */
export function extensionFor(param: CatalogueParam): string {
  switch (param.dataKind) {
    case "raster":
    case "file": // an untyped artifact: the catalogue's generic case (187 tools)
      return ".tif";
    case "vector":
      return ".geojson";
    case "table":
      return ".csv";
    case "text":
      return ".txt";
    case "json":
      return ".json";
    case "lidar":
      return ".las";
    default:
      return ".bin";
  }
}

export interface TranslatedTool {
  args: string[];
  input: Record<string, Uint8Array>;
}

function invalid(message: string, hint?: string): CtxError {
  return new CtxError(message, { code: "INVALID_INPUT", ...(hint !== undefined ? { hint } : {}) });
}

const paramList = (entry: CatalogueEntry): string =>
  entry.params.length === 0 ? "(no params)" : entry.params.map((param) => param.name).join(", ");

/** One param value, checked against its manifest entry and turned into either
 *  a /work file or an argv flag. No coercion happens here: a value that is not
 *  already the declared shape is rejected. */
function translateParam(
  entry: CatalogueEntry,
  param: CatalogueParam,
  value: unknown,
  args: string[],
  input: Record<string, Uint8Array>,
): void {
  if (param.kind === "output") {
    // An output is a /work path the script names; the adapter's injection
    // supplies one when the script does not.
    if (typeof value !== "string" || value === "") {
      throw invalid(
        `${entry.id}: "${param.name}" takes an output path, got ${describe(value)}`,
        'pass a /work path such as "/work/out.tif"',
      );
    }
    assertConfined(entry, param, value);
    args.push(`--${param.name}=${value}`);
    return;
  }

  if (param.kind === "input") {
    if (value instanceof ArrayBuffer) {
      const name = `${param.name}${extensionFor(param)}`;
      input[name] = new Uint8Array(value.slice(0)); // copy: the guest must not alias the caller's buffer
      args.push(`--${param.name}=/work/${name}`);
      return;
    }
    if (ArrayBuffer.isView(value)) {
      const view = value as ArrayBufferView;
      const name = `${param.name}${extensionFor(param)}`;
      input[name] = new Uint8Array(
        view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
      );
      args.push(`--${param.name}=/work/${name}`);
      return;
    }
    if (typeof value === "string") {
      // A URL or an existing /work path: the manifest allows both for inputs.
      assertConfined(entry, param, value);
      args.push(`--${param.name}=${value}`);
      return;
    }
    throw invalid(
      `${entry.id}: "${param.name}" takes raster/vector bytes or a path, got ${describe(value)}`,
      `pass an ArrayBuffer from ctx.raster, or a /work path such as "/work/${param.name}${extensionFor(param)}"`,
    );
  }

  if (param.kind === "enum") {
    const options = param.options ?? [];
    if (typeof value !== "string" || !options.includes(value)) {
      throw invalid(
        `${entry.id}: "${param.name}" must be one of ${options.join(", ")} — got ${describe(value)}`,
        "the manifest lists the allowed values; they are not coerced",
      );
    }
    args.push(`--${param.name}=${value}`);
    return;
  }

  const scalar = param.scalar ?? param.kind;
  if (scalar === "boolean" || scalar === "bool") {
    if (typeof value !== "boolean") {
      throw invalid(
        `${entry.id}: "${param.name}" is a boolean, got ${describe(value)}`,
        'pass true or false, not "true"',
      );
    }
    args.push(`--${param.name}=${String(value)}`);
    return;
  }
  if (scalar === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw invalid(
        `${entry.id}: "${param.name}" is an integer, got ${describe(value)}`,
        "pass a number, not a string",
      );
    }
    args.push(`--${param.name}=${String(value)}`);
    return;
  }
  if (scalar === "float" || scalar === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw invalid(
        `${entry.id}: "${param.name}" is a number, got ${describe(value)}`,
        "pass a number, not a string",
      );
    }
    args.push(`--${param.name}=${String(value)}`);
    return;
  }
  if (scalar === "string" || param.kind === "string" || param.kind === "unknown") {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw invalid(
        `${entry.id}: "${param.name}" is a string, got ${describe(value)}`,
        "pass a string, number or boolean",
      );
    }
    assertConfined(entry, param, String(value));
    args.push(`--${param.name}=${String(value)}`);
    return;
  }
  throw invalid(
    `${entry.id}: "${param.name}" has a manifest kind this adapter does not translate (${param.kind})`,
    "report it: the tool's manifest needs a kind the adapter knows",
  );
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (value instanceof ArrayBuffer) return "ArrayBuffer bytes";
  if (ArrayBuffer.isView(value)) return "typed-array bytes";
  return typeof value;
}

/** The confinement guard (#76): a path-shaped value must stay under /work, or
 *  be a URL. The guest's filesystem is the only place a Tool can reach, and
 *  the adapter says so up front instead of letting the guest fail obscurely. */
function assertConfined(entry: CatalogueEntry, param: CatalogueParam, value: string): void {
  if (value === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return; // URL (or empty)
  if (value.includes("\u0000")) {
    throw invalid(`${entry.id}: "${param.name}" contains a NUL byte`);
  }
  // Only absolute paths can escape: a bare name is relative to /work in the
  // guest, and free text (an expression, a field name) is not a path at all.
  const absolute = value.startsWith("/") || /^[a-z]:[\\/]/i.test(value);
  const escaped = value.split(/[\\/]/).some((part) => part === "..");
  if (absolute && !value.startsWith("/work/")) {
    throw invalid(
      `${entry.id}: "${param.name}" points outside /work (${value})`,
      "a Tool can only touch /work — pass an ArrayBuffer, a /work path, or a URL",
    );
  }
  if (escaped) {
    throw invalid(
      `${entry.id}: "${param.name}" climbs out of /work (${value})`,
      "paths are relative to /work and cannot contain ..",
    );
  }
}

/** The public contract: manifest params in, argv plus /work files out. */
export function translateParams(
  id: string,
  params: Record<string, unknown> | undefined,
): TranslatedTool & { entry: CatalogueEntry } {
  const entry = BY_ID.get(id);
  if (entry === undefined) {
    throw new CtxError(`tool "${id}" is not in the catalogue`, {
      code: "UNSUPPORTED",
      hint: "the catalogue panel lists every id; ids are case-sensitive",
    });
  }
  const args: string[] = [];
  const input: Record<string, Uint8Array> = {};
  const byName = new Map(entry.params.map((param) => [param.name, param]));
  for (const [name, value] of Object.entries(params ?? {})) {
    const param = byName.get(name);
    if (param === undefined) {
      throw invalid(`${id} has no parameter "${name}"`, `its params are: ${paramList(entry)}`);
    }
    if (value === undefined) continue;
    translateParam(entry, param, value, args, input);
  }
  for (const param of entry.params) {
    if (param.required && !args.some((arg) => arg.startsWith(`--${param.name}=`))) {
      throw invalid(`${id} needs "${param.name}"`, param.description || paramList(entry));
    }
  }
  return { args, input, entry };
}

/** Tools whose manifest declares an output file: the §10.7 rule applies to
 *  them, so a run that harvests nothing is an error, not a success. */
export function isFileProducing(entry: CatalogueEntry): boolean {
  if (entry.outputs !== undefined && entry.outputs.length > 0) return true;
  return entry.params.some((param) => param.name === "output" && param.kind !== "input");
}

/** The output param name the adapter injects when the script named none. */
export function outputParam(entry: CatalogueEntry): string | undefined {
  if (entry.outputs !== undefined && entry.outputs.length > 0) return entry.outputs[0];
  return entry.params.some((param) => param.name === "output") ? "output" : undefined;
}

/** The manifest entry for the tool's output param, so the injected path carries
 *  the extension the guest expects (.tif for a raster, .json/.csv for a report). */
export function outputManifestParam(entry: CatalogueEntry): CatalogueParam | undefined {
  const name = outputParam(entry);
  if (name === undefined) return undefined;
  return entry.params.find((param) => param.name === name);
}

/** The extension an injected output path should carry. A manifest that declares
 *  no dataKind for its output (the common case: a raster tool) keeps the
 *  historical .tif default; a declared kind follows it, so a report is .csv. */
export function outputExtensionFor(entry: CatalogueEntry): string {
  const param = outputManifestParam(entry);
  if (param === undefined || param.dataKind === undefined) return ".tif";
  return extensionFor(param);
}

export function hasFlag(args: readonly string[], name: string): boolean {
  return args.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

/** Per-run counters for the two caps #76 pins. */
export interface RunCaps {
  artifacts: number;
  bytes: number;
}

export function enforceCaps(caps: RunCaps, files: Record<string, ArrayBuffer>): void {
  const produced = Object.keys(files).length;
  if (caps.artifacts + produced > MAX_ARTIFACTS_PER_RUN) {
    throw new CtxError(
      `this run would produce ${caps.artifacts + produced} files; the cap is ${MAX_ARTIFACTS_PER_RUN} per run`,
      { code: "QUOTA", hint: "write fewer outputs per run, or split the work across runs" },
    );
  }
  let bytes = 0;
  for (const buffer of Object.values(files)) bytes += buffer.byteLength;
  if (caps.bytes + bytes > MAX_OUTPUT_BYTES_PER_RUN) {
    throw new CtxError(
      `this run would harvest ${((caps.bytes + bytes) / 2 ** 20).toFixed(0)} MiB of output; the cap is ${MAX_OUTPUT_BYTES_PER_RUN / 2 ** 20} MiB per run`,
      { code: "QUOTA", hint: "subset or clip the inputs, or write fewer outputs per run" },
    );
  }
  caps.artifacts += produced;
  caps.bytes += bytes;
}

const encoder = new TextEncoder();

/** Merged stdout, capped: the tail that matters stays, and the truncation is
 *  a line the user can see rather than a silent cut. */
export function capStdout(lines: string[]): string[] {
  let total = 0;
  const kept: string[] = [];
  for (const line of lines) {
    const bytes = encoder.encode(line).byteLength + 1;
    if (total + bytes > MAX_STDOUT_BYTES) {
      kept.push(
        `… output truncated at ${MAX_STDOUT_BYTES / 1024} KiB (${lines.length} lines total)`,
      );
      return kept;
    }
    total += bytes;
    kept.push(line);
  }
  return kept;
}

/** A stable 64-bit FNV-1a of the script, hex — the item's provenance says
 *  which code ran. Not a security primitive: it identifies a script revision
 *  for a human comparing two items, and it must be synchronous (assembleCtx
 *  builds the ctx in one turn). */
export function scriptHash(code: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of encoder.encode(code)) {
    hash = ((hash ^ BigInt(byte)) * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}
