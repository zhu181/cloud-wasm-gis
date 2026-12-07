# Custom WASM plugins run on browser_wasi_shim, not Extism

Custom extensions are WASI preview1 modules executed by `@bjorn3/browser_wasi_shim` with `/work` as a preopened directory, invoked as `ctx.plugin(bytes, input)`. Extism was the obvious standard choice, but its browser background-thread mode depends on `crossOriginIsolated`, which requires server-sent COOP/COEP headers and directly conflicts with the "static hosting only" constraint, and it would add a second plugin protocol alongside geolibre-wasm's own WASI tools.

**Consequences**

Plugin authors compile for ordinary `wasi_snapshot_preview1` with file I/O under `/work`; there is no host-function capability model, so a plugin is trusted code. `crossOriginIsolated` is unavailable by design, which also rules out later WAMR/Extism paths without a hosting change.
