# WASI plugin contract — verified against `@bjorn3/browser_wasi_shim` 0.4.2

Checked 2026-12-07 in a scratch dir (`/tmp/wasiprobe`, outside the repo): package installed from
npm, `typings/*.d.ts` + `dist/*.js` read, a real Rust plugin built with
`cargo build --release --target wasm32-wasip1` and executed through the shim under Node 26.14.0.
**[run]** = observed by execution, **[src]** = copied from the published build. Paths are relative to
`node_modules/@bjorn3/browser_wasi_shim/`; its `dist/*.js` are minified to one line (`dist/<file>.js:1`).

## Verdict

The contract is implementable as designed — **no fallback needed** — but five details must change:

1. `new WASI(args, env, fds)` **logs every syscall to `console` by default**; you must pass
   `{ debug: false }` as the 4th argument. **[run]**
2. The preopen must be `fds[3]` (contiguous after stdin/stdout/stderr) and its name must be
   `"/work"`, not `"."` or `"/"` — those two make every `/work/...` path return `ENOENT`. **[run]**
3. The contract's "`_start` invoked with argv (tool id + params)" should become
   `args = ["plugin", toolId, paramsJson]` (argv[0] is a program name; nothing validates it)
   or, better, `args = ["plugin", toolId]` plus `/work/params.json`.
4. Exit code comes from the **return value of `wasi.start(instance)`**; there is no
   `wasi.exitCode` and no exported `proc_exit`.
5. Read-only inputs are only enforced at *write* time (`ERRNO_BADF`), because wasi-libc 0.3+
   passes `fs_rights_base = 0n` to `path_open` — `open(O_WRONLY)` succeeds on a readonly file. **[run]**

Also: one `WASI` instance per run (fresh fds); `_start` is synchronous, so only
`worker.terminate()` can stop a runaway plugin — no in-worker timeout or cancel.

## Real API

Verbatim from `typings/`:

```ts
// typings/index.d.ts:1-7
export { WASI, WASIProcExit };
export { Fd, Inode } from "./fd.js";
export { File, Directory, OpenFile, OpenDirectory, PreopenDirectory, ConsoleStdout, } from "./fs_mem.js";
export { SyncOPFSFile, OpenSyncOPFSFile } from "./fs_opfs.js";
export { strace } from "./strace.js";
export * as wasi from "./wasi_defs.js";

// typings/wasi.d.ts:8-36
export declare class WASIProcExit extends Error { readonly code: number; constructor(code: number); }
export default class WASI {
    args: Array<string>;
    env: Array<string>;
    fds: Array<Fd>;
    inst: { exports: { memory: WebAssembly.Memory } };
    wasiImport: { [key: string]: (...args: Array<any>) => unknown };
    start(instance: { exports: { memory: WebAssembly.Memory; _start: () => unknown } }): number;
    initialize(instance: { exports: { memory: WebAssembly.Memory; _initialize?: () => unknown } }): void;
    constructor(args: Array<string>, env: Array<string>, fds: Array<Fd>, options?: Options); // Options = { debug?: boolean }
}

// typings/fs_mem.d.ts:3-6,104-124,134-137,159-176
export declare class OpenFile extends Fd { file: File; file_pos: bigint; constructor(file: File); }
export declare class PreopenDirectory extends OpenDirectory {
    prestat_name: string;
    constructor(name: string, contents: Map<string, Inode>);          // [string, Inode][] also accepted
    fd_prestat_get(): { ret: number; prestat: wasi.Prestat | null };
}
export declare class File extends Inode {
    data: Uint8Array; readonly: boolean;
    constructor(data: ArrayBuffer | SharedArrayBuffer | Uint8Array | Array<number>,
                options?: Partial<{ readonly: boolean }>);
    get size(): bigint;
}
export declare class Directory extends Inode {
    contents: Map<string, Inode>;
    constructor(contents: Map<string, Inode> | [string, Inode][]);
}
export declare class ConsoleStdout extends Fd {
    constructor(write: (buffer: Uint8Array) => void);
    static lineBuffered(write: (line: string) => void): ConsoleStdout;
}
```

Semantics **[src]** `dist/wasi.js:1`:

```js
start(instance){ this.inst=instance; try{ instance.exports._start(); return 0 }
                catch(e){ if(e instanceof WASIProcExit) return e.code; else throw e } }
proc_exit(exit_code){ throw new WASIProcExit(exit_code) }
```

- `start()` sets `wasi.inst`, so `wasiImport` **throws `TypeError: Cannot read properties of
  undefined (reading 'exports')`** if any import is called before `start()`. **[run]**
- `path_open` appends to `wasi.fds` and returns that index; preopens are positional, which is
  why `PreopenDirectory` must sit at index 3. **[src]**
- Exit code: `start()` returns it, and calling `instance.exports._start()` yourself instead
  leaks `WASIProcExit` — `catch` it and use `.code` (`msg: "exit with exit code 7"`). **[run]**
- Reading results: the map you passed in is the live VFS — `preopen.dir.contents.get("out.tif").data`
  is the final `Uint8Array`. Nested dirs are `Directory` inodes with their own `contents` Map. **[run]**

## Corrected plugin contract

```
run(wasmBytes, toolId, paramsJson, inputs: Map<name, Uint8Array>) -> { code, files, stdout, stderr }

1  const vfs = new Map<string, Inode>()
   vfs.set("params.json", new File(utf8(paramsJson)))
   for (const [name, bytes] of inputs) vfs.set(name, new File(bytes, { readonly: true }))
   const work = new PreopenDirectory("/work", vfs)          // index 3, name exactly "/work"
   const out: string[] = [], err: string[] = []
   const fds = [ new OpenFile(new File([])),                // 0 stdin (empty, EOF)
                 ConsoleStdout.lineBuffered(l => out.push(l)),
                 ConsoleStdout.lineBuffered(l => err.push(l)),
                 work ]                                     // 3 = preopen, do not reorder
2  const wasi = new WASI(["plugin", toolId, paramsJson], ["PLUGIN_TOOL=" + toolId], fds,
                          { debug: false })                 // debug:false is mandatory
   const { instance } = await WebAssembly.instantiate(wasmBytes,
                          { wasi_snapshot_preview1: wasi.wasiImport })
3  let code = -1, trap = null
   try { code = wasi.start(instance) }                       // sets inst, runs _start, maps proc_exit
   catch (e) { trap = e }                                    // RuntimeError (trap) OR a bare string
4  // harvest regardless of exit code: files written before a failure are kept [run]
   const files = new Map<string, Uint8Array>()
   walk(work.dir, "")                                        // walk(dir, prefix): for [n,i] of dir.contents
                                                             //   i instanceof Directory ? recurse : files.set(prefix+n, i.data)
5  return { code, files, stdout: out, stderr: err, trap }   // code -1/trap => no proc_exit (panic/unreachable)
```

`walk` must recurse (`inode.contents instanceof Map`); `preopen.dir` is the backing `Directory`
**[src]** `dist/fs_mem.js:1`. `File.data` is mutated in place by `fd_write`, so no re-read is needed.

## Minimal Rust plugin

`Cargo.toml`:

```toml
[package]
name = "holefill"
version = "0.1.0"
edition = "2021"
[profile.release]
opt-level = "s"
strip = true
panic = "abort"                     # smaller wasm; panics trap instead of unwinding
```

`src/main.rs` — builds unmodified for `--target wasm32-wasip1` (no crates, no wasi crate):

```rust
use std::fs;
use std::io::{self, Write};

fn main() {
    // argv[0] is a program name; tool id and params follow.
    let mut argv = std::env::args();
    let _prog = argv.next();
    let tool = argv.next().unwrap_or_default();
    let params = fs::read_to_string("/work/params.json").unwrap_or_default();
    let input = match fs::read("/work/input.tif") {
        Ok(b) => b,
        Err(e) => {
            let _ = writeln!(io::stderr(), "cannot read /work/input.tif: {}", e);
            std::process::exit(2);           // -> proc_exit(2) -> start() returns 2
        }
    };
    let result = input.iter().map(|b| b.wrapping_add(1)).collect::<Vec<u8>>();

    if let Err(e) = fs::write("/work/out.tif", &result) {
        let _ = writeln!(io::stderr(), "write failed: {}", e);
        std::process::exit(3);
    }
    let _ = writeln!(io::stdout(), "ok tool={} in={} out={}", tool, input.len(), result.len());
    // returning from main -> wasi-libc calls proc_exit(0) -> start() returns 0
}
```

Build (memory capped, see below):

```
rustup target add wasm32-wasip1
RUSTFLAGS="-C link-arg=--max-memory=67108864" cargo build --release --target wasm32-wasip1
```

## Traps

- **Debug logging is on by default.** `new WASI(a, e, fds)` → `options = {}` → `debug.enable(undefined)`
  → `enabled === undefined ? true : enabled` → `console.log("%c%s","color: #265BA0", …)` on every syscall.
  **[run]** `dist/debug.js:1`. Always pass `{ debug: false }`; the flag is a module-global singleton.
- **Preopen name is a path prefix, not a directory entry.** `/work` and `work` both resolve guest
  `/work/input.txt`; `.` and `/` make it `ENOENT` (my probe's plugin then exited 3). **[run]**
- **Absolute paths never reach `path_open` as absolute.** `Path.from` rejects any leading `/` and any
  `..` above the root with `ERRNO_NOTCAPABLE` (76). **[run]** `dist/fs_mem.js:1`. So `..`-escape is
  impossible, and a *non-libc* guest that passes `/work/x` directly (raw `path_open`, no prefix strip)
  gets 76. wasi-libc strips the preopen prefix, which is why normal Rust/C works.
- **`readonly: true` is a late, partial guard.** `File.path_open` returns `ERRNO_PERM` (63) when the
  caller requests `RIGHTS_FD_WRITE` (64) or `OFLAGS_TRUNC`, but wasi-libc passes `fs_rights_base = 0n`
  (**[run]** traced: `path_open(3, 1, ptr, 9, 0, 0n, 0n, 0, fdptr)`), so `open(O_WRONLY)` *succeeds*
  and only `fd_write` fails with `ERRNO_BADF` (8). Data is unchanged; the error just arrives late.
- **Unsupported syscalls throw JS strings, not Errors.** `sock_recv/send/shutdown/accept` →
  `throw "sockets not supported"`; `proc_raise` → `throw "raised signal 5"`. **[run]** A `catch (e)`
  that assumes `e instanceof Error` or reads `e.message` will crash. Normalise with `String(e)`.
- **Traps are `RuntimeError: unreachable`.** A Rust panic or aborted allocation makes `start()`
  throw instead of return — no number came back, so use exit code `-1` and keep the files harvested
  so far. Panic text still arrives on stderr (`thread 'main' (1) panicked at src\main.rs:6:20: boom`). **[run]**
- **`ConsoleStdout.lineBuffered` silently drops the last partial line** (no flush API): a plugin
  writing `eprint!("no newline at end")` produced zero captured lines. **[run]** Use
  `new ConsoleStdout(buf => chunks.push(buf))` if exact stderr matters, or require trailing `\n`.
- **`poll_oneoff` busy-waits** (`while(endTime > getNow()){}`), one clock subscription only; other
  event types and `subscriptions > 1` return `ERRNO_NOTSUP`. **[src]** A sleeping plugin blocks the
  worker for real wall time (no yield). **[run]**
- **`path_symlink` returns `ERRNO_NOTSUP`**, every unimplemented `Fd` method returns `ERRNO_NOTSUP`
  (58), `fd_close`/`fd_sync` return 0 — unsupported ops fail *quietly* as errno, never throw. **[src]**
- **No per-call memory ceiling and none settable from the host.** The module owns its `memory`; the
  shim never inspects it. Default Rust build: 17 pages (1,114,112 B) initial, **no maximum**, and a
  300 MB `Vec` allocated fine in Node. **[run]** Cap it at *link* time:
  `RUSTFLAGS="-C link-arg=--max-memory=67108864"` → the same 300 MB alloc aborts with
  `RuntimeError: unreachable` + `memory allocation of 314572800 bytes failed` on stderr, exit code
  `-1`. **[run]** Hard ceiling is wasm32's 4 GiB; the practical browser limit is the worker heap.
  Check `instance.exports.memory.buffer.byteLength / 65536` after the run for pages used.
- **No `node:` imports, no `Buffer`, no `process`** in `dist/` (grep: zero hits for `node:`, `process.`,
  `require(`; the only `ArrayBuffer` matches are JS built-ins) — safe in a Worker. Ambient globals used:
  `crypto.getRandomValues` (guarded with `"crypto" in globalThis`), `performance.now`, `Date`,
  `TextEncoder/TextDecoder`, `BigInt`. **[src]** `fs_opfs.js` is imported eagerly by `index.js` but
  touches no OPFS global at module scope.
- **`strace(imports, no_trace)` is flat**: pass `strace(wasi.wasiImport, ["fd_write"])`, not
  `{wasi_snapshot_preview1: …}` (that yields `LinkError: Import #0 … requires a callable`). **[run]**
- **Not covered at all:** `wasi-threads`, sockets, subprocesses, persistent FS, signals — redesign, not recompile.
