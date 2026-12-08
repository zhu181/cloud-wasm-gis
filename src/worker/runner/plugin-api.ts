// The script-facing `ctx.plugin` surface (docs/ctx-api.md §5) over the raw
// WASI host in plugin.ts. Two things are this layer's job and nothing else's:
// resolving which bytes to run, and shaping the outcome into a PluginResult
// that carries provenance like every other ctx output.

import type { PluginApi, PluginResult } from "../../editor/ctx.d.ts";
import type { FromWorker, StacItem } from "../protocol.ts";
import { CtxError } from "./errors.ts";
import { boundsOfFirstCog, filesToItem, type KernelRuntime } from "./kernel.ts";
import { runPlugin, type PluginOutcome, type PluginRunRequest } from "./plugin.ts";

export interface PluginRuntime extends KernelRuntime {
  post: (msg: FromWorker) => void;
  /** Merged tool/stdout lines for the console pane (worker-protocol §2). */
  stdout: string[];
  /** Plugins added with the UI's "Add .wasm" button, by the name they were
   *  added under. Scripts cannot fetch or read files, so this is the only
   *  route bytes take into a script. */
  plugins: ReadonlyMap<string, ArrayBuffer>;
}

/** Injection seam for tests: the real host instantiates a wasm module. */
export type PluginRunner = (wasm: ArrayBuffer, request: PluginRunRequest) => Promise<PluginOutcome>;

function toFiles(outcome: PluginOutcome): Record<string, ArrayBuffer> {
  const files: Record<string, ArrayBuffer> = {};
  for (const [path, data] of outcome.files) {
    // Copy out of the wasm-written view: ArrayBuffers are what cross the
    // worker boundary (protocol.ts "Transferables") and what assets describe.
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    files[path] = copy.buffer;
  }
  return files;
}

export function createPluginApi(rt: PluginRuntime, deps: { run?: PluginRunner } = {}): PluginApi {
  const run = deps.run ?? runPlugin;

  return {
    list() {
      return [...rt.plugins.keys()];
    },

    async run(wasm: ArrayBuffer | string, opts): Promise<PluginResult> {
      rt.checkCancel();
      const tool = opts?.tool;
      if (typeof tool !== "string" || tool.length === 0) {
        throw new CtxError("ctx.plugin.run needs a tool id", {
          code: "INVALID_INPUT",
          hint: "opts.tool becomes argv[1]; most plugins expect their subcommand here",
        });
      }

      let bytes: ArrayBuffer;
      if (typeof wasm === "string") {
        const found = rt.plugins.get(wasm);
        if (found === undefined) {
          const names = [...rt.plugins.keys()];
          throw new CtxError(`no plugin named ${JSON.stringify(wasm)}`, {
            code: "INVALID_INPUT",
            hint:
              names.length > 0
                ? `added plugins: ${names.join(", ")}`
                : 'add one with the "Add .wasm" button, then pass its name',
          });
        }
        bytes = found;
      } else if (wasm instanceof ArrayBuffer) {
        bytes = wasm;
      } else {
        throw new CtxError("ctx.plugin.run needs wasm bytes or a plugin name", {
          code: "INVALID_INPUT",
          hint: "pass the ArrayBuffer from the upload, or the name it was added under",
        });
      }

      // _start blocks this thread, so the main thread's watchdog needs the
      // signal before the call, not after (worker-protocol §2 "Worker death").
      rt.post({ type: "pluginStarted", runId: rt.runId, tool });

      let outcome: PluginOutcome;
      try {
        outcome = await run(bytes, {
          tool,
          ...(opts.args !== undefined ? { args: opts.args } : {}),
          ...(opts.params !== undefined ? { params: opts.params } : {}),
          ...(opts.input !== undefined ? { input: opts.input } : {}),
        });
      } catch (e) {
        if (e instanceof CtxError) throw e; // an instantiation failure is ours
        throw new CtxError(`plugin could not be instantiated: ${String(e)}`, {
          code: "PLUGIN_TRAP",
          hint: "the file must be a self-contained wasm32-wasip1 module with _start",
        });
      }

      // §2: the console pane shows the run's stdout lines; plugin output is
      // the only thing slicing into that array so far.
      for (const line of outcome.stdout) rt.stdout.push(line);
      for (const line of outcome.stderr) rt.stdout.push(`stderr: ${line}`);

      const files = toFiles(outcome);
      const bbox = await boundsOfFirstCog(files, rt);
      const item: StacItem = filesToItem({
        id: `plugin-${tool}-${rt.runId}`,
        tool,
        files,
        runId: rt.runId,
        bbox,
        processedBy: "plugin",
      });

      return {
        code: outcome.trap === null ? outcome.code : -1,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        files,
        trap: outcome.trap,
        item,
      };
    },
  };
}
