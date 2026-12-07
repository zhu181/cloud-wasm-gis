# One long-lived Web Worker, serial scripts, zero-copy transfer

All script execution happens in a single resident worker rather than a worker per run, because instantiating the ~24MB WASM kernel costs a cold start that would blow the 2-second star-chain budget. Scripts run one at a time, COG/vector bytes move to and from the main thread as transferables, and long runs are cancelled cooperatively through `ctx.checkCancel()`.

**Consequences**

No parallel analysis in the first version; a hung script blocks the queue until it yields or is terminated. Concurrency is left as an extension point with its own memory multiplier.
