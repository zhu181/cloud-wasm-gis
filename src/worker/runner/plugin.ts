// The WASI plugin host (docs/ctx-api.md §5), verified against
// @bjorn3/browser_wasi_shim 0.4.2 in research/wasi-plugin-contract.md.
//
// The five details that doc locked in are load-bearing here and look like
// mistakes otherwise:
// - `{ debug: false }` is mandatory, or the shim logs every syscall.
// - the preopen must be `fds[3]` and named exactly "/work".
// - argv is ["plugin", tool, ...args]; the tool id is also in $PLUGIN_TOOL.
// - the exit code is the return value of `wasi.start()`, and a trap is a
//   throw out of it (code -1) — not a proc_exit.
// - inputs are readonly but only fail at write time (wasi-libc opens with
//   fs_rights_base = 0n), so a plugin may still open one for reading.
//
// `_start` is one synchronous call: nothing here can interrupt a runaway
// plugin. The runner kills the worker instead (worker-protocol.md "Worker
// death"), which is why `ctx.plugin.run` reports before it blocks.

import {
  ConsoleStdout,
  Directory,
  File,
  Inode,
  OpenFile,
  PreopenDirectory,
  WASI,
} from "@bjorn3/browser_wasi_shim";
import { CtxError } from "./errors.ts";

/** What a script asks for: argv + /work contents (docs/ctx-api.md §5). */
export interface PluginRunRequest {
  /** argv[1]; the plugin decides what it means. */
  tool: string;
  /** argv[2..], appended verbatim. */
  args?: string[];
  /** Written to /work/params.json when present. */
  params?: unknown;
  /** Mounted readonly at /work/<name>. Flat names only: no path escapes. */
  input?: Record<string, ArrayBuffer>;
}

/** The raw outcome of one `_start`, before the API layer shapes it. */
export interface PluginOutcome {
  code: number;
  stdout: string[];
  stderr: string[];
  files: Map<string, Uint8Array>;
  trap: string | null;
}

const NAMES_FORBIDDEN = /[/\\\0]/;

/** A flat /work name: the VFS is one directory, so a path in a name is a bug. */
function assertFlatName(name: string): void {
  if (name.length === 0 || NAMES_FORBIDDEN.test(name) || name === "." || name === "..") {
    throw new CtxError(`input name ${JSON.stringify(name)} is not a plain file name`, {
      code: "INVALID_INPUT",
      hint: "mount inputs by bare file name; the plugin sees them at /work/<name>",
    });
  }
}

function describeTrap(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message;
  if (typeof thrown === "string" && thrown.length > 0) return thrown;
  return "trapped";
}

/** Harvests /work recursively into a flat map; nested paths survive. */
function harvest(root: Directory, skip: ReadonlySet<string>): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const walk = (dir: Directory, prefix: string): void => {
    for (const [name, inode] of dir.contents) {
      // Inputs and params.json are already in the VFS on the way in; a
      // harvest that echoed them back would report them as plugin output.
      if (prefix === "" && skip.has(name)) continue;
      if (inode instanceof Directory) walk(inode, `${prefix}${name}/`);
      else if (inode instanceof File) files.set(`${prefix}${name}`, inode.data);
    }
  };
  walk(root, "");
  return files;
}

/**
 * Runs one plugin module against a fresh VFS. Never throws for a plugin's own
 * failure: a non-zero exit and a trap are both outcomes (§5's PluginResult).
 */
export async function runPlugin(
  wasm: ArrayBuffer,
  request: PluginRunRequest,
): Promise<PluginOutcome> {
  const vfs = new Map<string, Inode>();
  const skip = new Set<string>();
  if (request.params !== undefined) {
    vfs.set("params.json", new File(new TextEncoder().encode(JSON.stringify(request.params))));
    skip.add("params.json");
  }
  for (const [name, bytes] of Object.entries(request.input ?? {})) {
    assertFlatName(name);
    vfs.set(name, new File(bytes, { readonly: true }));
    skip.add(name);
  }

  const work = new PreopenDirectory("/work", vfs);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const fds = [
    new OpenFile(new File([])), // 0: stdin, empty, EOF
    ConsoleStdout.lineBuffered((line) => stdout.push(line)),
    ConsoleStdout.lineBuffered((line) => stderr.push(line)),
    work, // 3: the preopen — positional, do not reorder
  ];
  const wasi = new WASI(
    ["plugin", request.tool, ...(request.args ?? [])],
    [`PLUGIN_TOOL=${request.tool}`],
    fds,
    { debug: false },
  );

  const { instance } = await WebAssembly.instantiate(wasm, {
    wasi_snapshot_preview1: wasi.wasiImport,
  });

  let code = -1;
  let trap: string | null = null;
  try {
    // Sets wasi.inst, runs _start, and maps proc_exit to its code.
    code = wasi.start(
      instance as { exports: { memory: WebAssembly.Memory; _start: () => unknown } },
    );
  } catch (thrown) {
    // A RuntimeError (unreachable/panic) or a bare string; files written
    // before the failure are still harvested (§5 step 4).
    trap = describeTrap(thrown);
  }

  return { code, stdout, stderr, files: harvest(work.dir, skip), trap };
}
