/**
 * Plugin identity from the wasm binary itself (#81).
 *
 * A plugin's name and version are facts the module carries: the "names" custom
 * section (id 0, emitted by most toolchains as `wasm-ld`'s `name` section) and
 * the `producers` section (id 0, field `language`/`processed-by`) — but the
 * *authoring* convention this project pins is simpler and toolchain-free: a
 * custom section named `cwgp` whose payload is a tiny JSON object,
 *
 *     {"name": "ndvi", "version": "1.2.0"}
 *
 * because that is what `examples/plugin-template/` writes and what a reviewer
 * can see with `wasm-objdump -x`. When the section is absent the panel falls
 * back to the filename, which is what a user typed into the file dialog — no
 * guessing, and no silent rename of something already running.
 *
 * The parser is deliberately small and defensive: it walks the binary's
 * section table (length-prefixed LEB128), reads only the custom sections, and
 * returns null on anything malformed. It never instantiates the module.
 */

export interface PluginIdentity {
  /** Display name: the `cwgp` section's `name`, else the filename. */
  readonly name: string;
  /** Semver as authored, or null when the binary did not say. */
  readonly version: string | null;
  /** Where `name` came from — the panel says so, so the user can tell. */
  readonly source: "binary" | "filename";
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const SECTION_CUSTOM = 0;
const IDENTITY_SECTION = "cwgp";

/** The identity a module carries, with the filename as the fallback name. */
export function pluginIdentity(wasm: ArrayBuffer, filename: string): PluginIdentity {
  const payload = readIdentitySection(wasm);
  // The fallback keeps the extension: docs/ctx-api.md §5 pins
  // `ctx.plugin.run("ndvi.wasm", …)` for a module added under that filename.
  const fallback = filename;
  if (payload === null) return { name: fallback, version: null, source: "filename" };
  const name =
    typeof payload.name === "string" && payload.name.trim() !== "" ? payload.name.trim() : fallback;
  const version =
    typeof payload.version === "string" && payload.version.trim() !== ""
      ? payload.version.trim()
      : null;
  return { name, version, source: "binary" };
}

/** The parsed `cwgp` JSON, or null when absent/unreadable. */
function readIdentitySection(wasm: ArrayBuffer): Record<string, unknown> | null {
  const bytes = new Uint8Array(wasm);
  if (bytes.length < 8) return null;
  for (let i = 0; i < 4; i += 1) if (bytes[i] !== WASM_MAGIC[i]) return null;

  let offset = 8; // magic + version
  while (offset < bytes.length) {
    const sectionId = bytes[offset];
    offset += 1;
    const size = readUleb(bytes, offset);
    if (size === null) return null;
    offset = size.next;
    const end = offset + size.value;
    if (end > bytes.length) return null;

    if (sectionId === SECTION_CUSTOM) {
      const nameLength = readUleb(bytes, offset);
      if (nameLength === null) return null;
      const nameStart = nameLength.next;
      const nameEnd = nameStart + nameLength.value;
      if (nameEnd > end) return null;
      const name = new TextDecoder().decode(bytes.subarray(nameStart, nameEnd));
      if (name === IDENTITY_SECTION) {
        const text = new TextDecoder().decode(bytes.subarray(nameEnd, end));
        try {
          const parsed: unknown = JSON.parse(text);
          return typeof parsed === "object" && parsed !== null
            ? (parsed as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      }
    }
    offset = end;
  }
  return null;
}

/** Unsigned LEB128 at `at`: the value and the index just past it. */
function readUleb(bytes: Uint8Array, at: number): { value: number; next: number } | null {
  let result = 0;
  let shift = 0;
  let index = at;
  while (index < bytes.length) {
    const byte = bytes[index] as number;
    index += 1;
    result += (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: index };
    shift += 7;
    if (shift > 35) return null; // longer than any section length we accept
  }
  return null;
}

/**
 * Builds a wasm binary that is `base` plus a `cwgp` custom section. The
 * template's build script does this in Rust; tests use this so the parsing
 * half is proven against a real, spec-shaped binary rather than a fixture blob.
 */
export function withIdentitySection(
  base: ArrayBuffer,
  identity: { name: string; version?: string },
): ArrayBuffer {
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(IDENTITY_SECTION);
  const payloadBytes = encoder.encode(
    JSON.stringify(identity.version === undefined ? { name: identity.name } : identity),
  );
  const body = new Uint8Array(1 + nameBytes.length + payloadBytes.length);
  body[0] = nameBytes.length; // custom-section names are short: one LEB128 byte
  body.set(nameBytes, 1);
  body.set(payloadBytes, 1 + nameBytes.length);

  const out = new Uint8Array(base.byteLength + 2 + body.length);
  out.set(new Uint8Array(base), 0);
  out[base.byteLength] = SECTION_CUSTOM;
  out[base.byteLength + 1] = body.length; // likewise short
  out.set(body, base.byteLength + 2);
  return out.buffer;
}
