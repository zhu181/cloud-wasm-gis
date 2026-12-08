// toCtxError mapping per docs/ctx-api.md §9 (pinned, text-preserving).
import { describe, expect, it } from "vite-plus/test";
import { CtxError, toCtxError } from "../src/worker/runner/errors.ts";

describe("toCtxError (ctx-api §9)", () => {
  it("passes a CtxError through unchanged", () => {
    const original = new CtxError("range unsupported", {
      code: "RANGE_UNSUPPORTED",
      hint: "use a COG host",
    });
    expect(toCtxError(original, "INTERNAL")).toBe(original);
    expect(original.code).toBe("RANGE_UNSUPPORTED");
    expect(original.hint).toBe("use a COG host");
  });

  it("wraps an Error with the given code, keeping message and cause", () => {
    const cause = new Error("band 3 out of range");
    const err = toCtxError(cause, "DECODE");
    expect(err).toBeInstanceOf(CtxError);
    expect(err.message).toBe("band 3 out of range");
    expect(err.code).toBe("DECODE");
    expect(err.cause).toBe(cause);
  });

  it("stringifies a raw string throw with unchanged text", () => {
    const err = toCtxError("sockets not supported", "TOOL_FAILED");
    expect(err.message).toBe("sockets not supported");
    expect(err.code).toBe("TOOL_FAILED");
    expect(err.cause).toBe("sockets not supported");
  });

  it("stringifies non-string non-Error throws", () => {
    const err = toCtxError({ unexpected: true }, "PLUGIN_TRAP");
    expect(err.message).toBe("[object Object]");
    expect(err.code).toBe("PLUGIN_TRAP");
  });
});
