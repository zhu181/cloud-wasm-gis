# Scripts run via `new Function("ctx", code)` with shadowed globals

User scripts are executed in the worker with `new Function("ctx", code)`, injecting only `ctx`, and shadowing `fetch`, `XMLHttpRequest`, `WebSocket`, `Worker`, `importScripts`, and `eval` inside that scope so I/O is forced through `ctx`. This is deliberately an ergonomics boundary, not a security boundary: the worker still owns its own globals and the code is trusted.

**Considered options**

- **Accept as-is with no shadowing**: zero cost, but scripts silently bypass `ctx` and break the "all data goes through `ctx`" contract.
- **Nested restricted worker**: stronger isolation, but adds a second message hop that complicates transferables for no security guarantee.

**Consequences**

Do not describe this as a sandbox in user-facing docs without the caveat; a real boundary would need a separate origin or a WASM-hosted interpreter.
