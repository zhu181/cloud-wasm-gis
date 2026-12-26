# Plugin starter template

A complete, buildable cloud-wasm-gis plugin. The guide is
[docs/plugin-authoring.md](../../docs/plugin-authoring.md); this file is the 30-second version.

```sh
./build.sh
# built cwgp-plugin.wasm (67786 bytes) as cwgp-plugin@0.1.0
```

Then in the app: **Plugins → Add .wasm →** `cwgp-plugin.wasm`, and from a script:

```ts
const result = await ctx.plugin.run("cwgp-plugin", { tool: "echo", args: ["hello"] });
const text = new TextDecoder().decode(result.files["out.txt"]); // "hello"
```

What you are looking at:

| File | Why it exists |
| --- | --- |
| `src/main.rs` | `argv`/env/`/work` contract, two tools (`echo`, `copy`), non-zero exit on failure |
| `Cargo.toml` | `wasm32-wasip1` target, size-first release profile — no dependencies on purpose |
| `build.sh` | builds, then stamps the `cwgp` custom section that names the module `name@version` |
| `cwgp-plugin.wasm` | the built module, committed so the journey test (`tests/plugin.spec.ts`) runs it |

Change the name and version in `Cargo.toml`, rebuild, and the panel shows the new identity. Keep the
`name` stable across versions: `ctx.plugin.run("cwgp-plugin", …)` is the script-visible name.

Things the host will not forgive (details in the guide, §2): `_start` is synchronous and
uncancellable, it gets 30 seconds, the module's memory is linked into the tab, and the filesystem is
`/work` and nothing else.
