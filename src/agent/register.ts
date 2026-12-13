// Registration of the agent tools (docs/design/ai-integration.md §3.4).
//
// Tools are registered once per page and unregistered by aborting one
// controller — a tool that outlived its Run would be a stale handle. Native
// WebMCP wins; the polyfill is only fetched when the platform lacks it, and
// only in a secure context (the API does not exist on a plain-http LAN origin,
// so there is nothing to shim there either).
//
// Browsers are reached through a narrow structural view of the globals: the
// unit tests run under node, where `document` and `window` do not exist.

import { createAgentTools, type AgentBridge, type AgentToolOptions } from "./tools.ts";

interface DocLike {
  modelContext?: WebMCP.ModelContext;
}

interface WindowLike {
  addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: () => void): void;
}

/**
 * Registers the three tools and resolves to the function that unregisters them.
 * Resolves to a no-op when the platform offers no tool surface at all.
 */
export async function registerAgentTools(
  bridge: AgentBridge,
  options: AgentToolOptions = {},
  doc: DocLike = (globalThis as { document?: DocLike }).document ?? {},
): Promise<() => void> {
  if (doc.modelContext === undefined) {
    const secure = (globalThis as { isSecureContext?: boolean }).isSecureContext ?? false;
    if (!secure) return () => {};
    try {
      await import("@w3c/webmcp-polyfill/auto");
    } catch {
      return () => {};
    }
  }

  const context = doc.modelContext;
  if (context === undefined) return () => {};

  const controller = new AbortController();
  for (const tool of createAgentTools(bridge, options)) {
    try {
      await context.registerTool(tool, { signal: controller.signal });
    } catch {
      // One tool failing to register must not take the others down with it.
    }
  }

  const win = (globalThis as { window?: WindowLike }).window;
  const unregister = (): void => controller.abort();
  win?.addEventListener("beforeunload", unregister, { once: true });
  return () => {
    win?.removeEventListener("beforeunload", unregister);
    unregister();
  };
}
