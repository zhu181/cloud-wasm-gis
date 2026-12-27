// The script sandbox (docs/ctx-api.md §8; ADR-0006): user code is compiled
// with new Function("ctx", body) and the DOM/network globals are shadowed
// with throwing stubs. This is an ERGONOMICS boundary that keeps scripts on
// ctx — explicitly not security (Function constructor escape is possible),
// and stated as such in the UI.
//
// Sloppy mode is deliberate: shadowing `eval` with a const only parses
// outside strict mode (a "use strict" prologue would make it a SyntaxError).

import type { Ctx } from "../../editor/ctx.d.ts";

const BLOCKED = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "Worker",
  "importScripts",
  "eval",
] as const;

export type CompiledScript = (ctx: Ctx) => Promise<unknown>;

export function compileScript(code: string): CompiledScript {
  const stubs = BLOCKED.map(
    (name) =>
      `const ${name} = function () { throw new Error("${name} is not available in ctx scripts (ctx-api §8): use ctx instead"); };`,
  ).join("\n");
  // console.* is forwarded to ctx.log with a "script:" prefix so script output
  // is observable through run_script logs without breaking the normal return path.
  const consoleStub = [
    "const console = {",
    '  log: (...args) => ctx.log.info("script: " + args.map(String).join(" ")),',
    '  info: (...args) => ctx.log.info("script: " + args.map(String).join(" ")),',
    '  warn: (...args) => ctx.log.warn("script: " + args.map(String).join(" ")),',
    '  error: (...args) => ctx.log.error("script: " + args.map(String).join(" ")),',
    '  debug: (...args) => ctx.log.debug("script: " + args.map(String).join(" ")),',
    "};",
  ].join("\n");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sandbox itself (ADR-0006): user code runs through new Function with DOM/network globals shadowed; not a security boundary.
  const factory = new Function(
    "ctx",
    `${stubs}\n${consoleStub}\nreturn (async () => {\n${code}\n})();`,
  );
  return factory as CompiledScript;
}
