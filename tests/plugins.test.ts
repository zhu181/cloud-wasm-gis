// #81: a plugin's name and version come from the binary when it carries a
// `cwgp` custom section, and from the filename otherwise — never guessed.

import { describe, expect, it } from "vite-plus/test";
import { pluginIdentity, withIdentitySection } from "../src/plugins.ts";

const EMPTY_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;

describe("plugin identity (#81)", () => {
  it("falls back to the filename when the binary says nothing", () => {
    const identity = pluginIdentity(EMPTY_MODULE, "ndvi-tool.wasm");
    expect(identity).toEqual({ name: "ndvi-tool.wasm", version: null, source: "filename" });
  });

  it("reads the cwgp section: name and version", () => {
    const wasm = withIdentitySection(EMPTY_MODULE, { name: "ndvi", version: "1.2.0" });
    const identity = pluginIdentity(wasm, "uploaded-file.wasm");
    expect(identity).toEqual({ name: "ndvi", version: "1.2.0", source: "binary" });
  });

  it("accepts a name without a version", () => {
    const wasm = withIdentitySection(EMPTY_MODULE, { name: "ndvi" });
    expect(pluginIdentity(wasm, "x.wasm")).toEqual({
      name: "ndvi",
      version: null,
      source: "binary",
    });
  });

  it("keeps other custom sections and still finds ours", () => {
    // A `name` section first (id 0, "name"), then ours — the walk must skip it.
    const encoder = new TextEncoder();
    const namePayload = encoder.encode("name");
    const other = new Uint8Array([0x00, 1 + namePayload.length, 4, ...namePayload]);
    const withOther = new Uint8Array(EMPTY_MODULE.byteLength + other.length);
    withOther.set(new Uint8Array(EMPTY_MODULE), 0);
    withOther.set(other, EMPTY_MODULE.byteLength);

    const wasm = withIdentitySection(withOther.buffer, { name: "later", version: "0.1.0" });
    expect(pluginIdentity(wasm, "f.wasm").name).toBe("later");
  });

  it("ignores a malformed section instead of throwing", () => {
    const encoder = new TextEncoder();
    const json = encoder.encode("{not json");
    const body = new Uint8Array(1 + 4 + json.length);
    body[0] = 4;
    body.set(encoder.encode("cwgp"), 1);
    body.set(json, 5);
    const out = new Uint8Array(EMPTY_MODULE.byteLength + 2 + body.length);
    out.set(new Uint8Array(EMPTY_MODULE), 0);
    out[EMPTY_MODULE.byteLength] = 0;
    out[EMPTY_MODULE.byteLength + 1] = body.length;
    out.set(body, EMPTY_MODULE.byteLength + 2);

    expect(pluginIdentity(out.buffer, "fallback.wasm").source).toBe("filename");
  });

  it("rejects a truncated binary rather than reading past the end", () => {
    const wasm = withIdentitySection(EMPTY_MODULE, { name: "ndvi", version: "1.0.0" });
    const truncated = wasm.slice(0, wasm.byteLength - 6);
    expect(pluginIdentity(truncated, "cut.wasm").source).toBe("filename");
  });

  it("rejects a non-wasm buffer", () => {
    const notWasm = new TextEncoder().encode("definitely not wasm").buffer;
    expect(pluginIdentity(notWasm, "text.wasm")).toEqual({
      name: "text.wasm",
      version: null,
      source: "filename",
    });
  });
});

describe("the shipped template (#81)", () => {
  // The template's module is committed so the journey test can run it. A
  // rebuild that changes Cargo.toml but forgets ./build.sh would leave the
  // panel showing an identity the crate no longer claims — cheap to catch
  // here, invisible until someone uploads it otherwise.
  it("carries the name and version its Cargo.toml declares", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const dir = fileURLToPath(new URL("../examples/plugin-template/", import.meta.url));
    const manifest = readFileSync(`${dir}Cargo.toml`, "utf8");
    const name = /^name\s*=\s*"(.+)"/m.exec(manifest)?.[1];
    const version = /^version\s*=\s*"(.+)"/m.exec(manifest)?.[1];
    expect(name).toBeTruthy();
    expect(version).toBeTruthy();

    const wasm = readFileSync(`${dir}cwgp-plugin.wasm`);
    const identity = pluginIdentity(
      wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength),
      "cwgp-plugin.wasm",
    );
    expect(identity).toEqual({ name, version, source: "binary" });
  });
});
