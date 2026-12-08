// CtxError + toCtxError normalisation (docs/ctx-api.md §9). Normalisation is
// mandatory at every package boundary: no raw string throw escapes to the
// script. geolibre-wasm and browser_wasi_shim throw bare strings — toCtxError
// keeps their text unchanged.

import type { CtxErrorCode } from "../protocol.ts";

export class CtxError extends Error {
  code: CtxErrorCode;
  hint?: string;

  constructor(message: string, opts: { code: CtxErrorCode; cause?: unknown; hint?: string }) {
    super(message);
    this.name = "CtxError";
    this.code = opts.code;
    if (opts.hint !== undefined) this.hint = opts.hint;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/** docs/ctx-api.md §9, pinned: CtxError passthrough, Error keeps its message,
 *  a string throw keeps its exact text; cause is always populated. */
export function toCtxError(e: unknown, code: CtxErrorCode): CtxError {
  if (e instanceof CtxError) return e;
  if (e instanceof Error) return new CtxError(e.message, { code, cause: e });
  return new CtxError(String(e), { code, cause: e });
}

export const invalidInput = (message: string, hint?: string): CtxError =>
  new CtxError(message, { code: "INVALID_INPUT", hint });

export const notFound = (message: string, hint?: string): CtxError =>
  new CtxError(message, { code: "NOT_FOUND", hint });

export const networkError = (message: string, hint?: string): CtxError =>
  new CtxError(message, { code: "NETWORK", hint });

export const rangeUnsupported = (message: string, hint?: string): CtxError =>
  new CtxError(message, { code: "RANGE_UNSUPPORTED", hint });

export const decodeError = (message: string, hint?: string): CtxError =>
  new CtxError(message, { code: "DECODE", hint });

export const quotaError = (message: string, hint?: string): CtxError =>
  new CtxError(message, { code: "QUOTA", hint });
