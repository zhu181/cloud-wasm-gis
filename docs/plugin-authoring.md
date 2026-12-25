# Writing a plugin

A plugin is a **wasm32-wasip1 module** you upload with the panel's "Add .wasm". It runs locally in
the worker, gets a filesystem sandboxed to `/work`, and hands back whatever files it wrote there.
There is no hosted build service and no registry: you build it, you upload it, the bytes never leave
your machine (#81).

`examples/plugin-template/` is the whole thing in about 120 lines of Rust:

```sh
cd examples/plugin-template
./build.sh                      # cargo build --release --target wasm32-wasip1
# → cwgp-plugin.wasm, named and versioned by its own cwgp section
```

## 1. The contract

The host (`src/worker/runner/plugin.ts`) provides exactly this, and nothing more:

| Channel | Value |
| --- | --- |
| `argv` | `["plugin", <tool>, ...args]` — `argv[1]` is `opts.tool` from the script |
| environment | `PLUGIN_TOOL=<tool>` (the same fact, for tools that only read env) |
| `fds[3]` | the preopen `/work`, positional — do not reorder |
| stdin | empty, immediate EOF |
| stdout / stderr | captured line-buffered, merged into `result.stdout` |
| imports | `wasi_snapshot_preview1` only |

Called as:

```ts
const result = await ctx.plugin.run("cwgp-plugin", { tool: "echo", args: ["hello"] });
// result: { code, trap, stdout, files, item }
```

- `params` in the script call arrives as `/work/params.json`.
- Inputs are written into `/work/<name>` **readonly**; a write fails at the moment of the write,
  not on open.
- The harvest walks `/work` recursively, so `tiles/15/4779/16383.png` survives. Files the host put
  there on the way in (`params.json`, the inputs) are filtered out — only what you created comes back.
- A **non-zero exit is a result, not an exception**: `code` and `trap` describe it, `files` still
  holds what was written before the failure, and `item` is still built. Only a module that will not
  instantiate (not wasm32-wasip1) raises `PLUGIN_TRAP` with nothing having run.
- Asset hrefs are `local://<runId>/<path>` with `processed_by: "plugin"`.

## 2. The four limits you must design around

These are not advisory; they are what the host enforces, and each one is a way to lose work if you
ignore it:

1. **`_start` is synchronous and cannot be cancelled.** It is one call into wasm. Keep a `_start`
   under a few seconds; do the long thing in the script, not inside the plugin.
2. **30 s wall clock per `_start`.** The main thread arms a timer; on expiry it terminates the
   worker and reports `PLUGIN_TRAP`. Work done before that is gone with the worker.
3. **Your linear memory is linked into the tab.** A module that reserves gigabytes fails the tab,
   not the plugin. Prefer `opt-level = "z"`, avoid `Vec::with_capacity(huge)`, and stream rather
   than buffer where you can.
4. **The filesystem sandbox is `/work` and nothing else.** No network, no DOM, no host files. If you
   need bytes from elsewhere, the *script* fetches them and passes them as inputs.

## 3. Trust

Uploading a module is running **trusted code**. The sandbox above is what you get; it is not a
security boundary against a hostile module — a module can burn CPU and memory until the worker is
killed. The panel says so before the file dialog opens. Only add `.wasm` files you built or read.

## 4. Naming: the `cwgp` custom section

The panel shows a module as `name@version` when the binary says so, and as the filename otherwise.
The convention is a custom section named `cwgp` whose payload is a small JSON object:

```json
{"name": "ndvi", "version": "1.2.0"}
```

`build.sh` writes it from `Cargo.toml` after `cargo build`, so the two can never disagree:

```js
const body = Buffer.concat([Buffer.from([4]), Buffer.from("cwgp"), Buffer.from(JSON.stringify({ name, version }))]);
fs.writeFileSync(out, Buffer.concat([wasm, Buffer.from([0x00, body.length]), body]));
```

Rules the panel relies on (`src/plugins.ts`):

- The **script-visible name is `name`**, without the version: `ctx.plugin.run("ndvi", …)`. Uploading
  v1.3.0 under the same `name` replaces v1.2.0 for that name, so scripts keep working across plugin
  versions. The version is display only.
- No section, or an unreadable one: the name is the **filename including the extension**, because
  `ctx.plugin.run("ndvi.wasm", …)` is what docs/ctx-api.md §5 pins. Nothing is silently renamed.
- A section that does not parse is ignored, never fatal — the fallback is the filename.

## 5. Distribution

There is none in v1, by decision (#81): no registry, no in-app catalogue, no URL install. A plugin
travels as a `.wasm` file, like a script travels as text. `ctx.plugin.list()` names what this
session has added.

## 6. Debugging

- `ctx.log.info(...)` from the script shows `result.code`, `result.stdout` and `result.trap`.
- Inside the plugin, `eprintln!`/`println!` both land in `result.stdout`.
- A trap's message is Rust's panic text (`unreachable`, `memory access out of bounds`, …), reported
  as `result.trap` — the app stays alive; only a 30 s overrun costs a worker restart.
- To test outside the app, any wasip1 runtime works; with `wasmtime`:
  `wasmtime run --dir /work::/work cwgp-plugin.wasm -- echo hi`, with `params.json` in that
  directory. The app is the authority, though: the journey test
  (`tests/plugin.spec.ts` "the shipped starter template runs…") runs this exact module through the
  real host, so a change that breaks the template breaks CI before it reaches you.
