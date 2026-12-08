// Runtime backend discovery — ADR-0011 / #16.
//
// The page fetches `<BASE_URL>config.json` at boot. No such file is committed:
// the default `dist/` ships backend-free, which is what the no-backend
// Playwright test asserts. Any failure (non-200, malformed JSON, network error)
// degrades silently to "no backend" with one console.warn — a half-written
// optional backend must never take the page down.

export interface BackendConfig {
  backendUrl: string;
}

let warned = false;

/** Reset the warn-once latch between tests. */
export function resetWarnOnceForTests(): void {
  warned = false;
}

function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[thin-backend] ${message}`);
}

export async function discoverBackend(baseUrl: string): Promise<BackendConfig | null> {
  try {
    const response = await fetch(`${baseUrl}config.json`);
    if (!response.ok) {
      // 404 is the normal no-backend case; other statuses are equally fatal.
      warnOnce(`no backend: config.json fetch returned ${response.status}`);
      return null;
    }
    const parsed = (await response.json()) as { backendUrl?: unknown };
    if (typeof parsed.backendUrl !== "string" || parsed.backendUrl === "") {
      throw new Error("config.json has no backendUrl string");
    }
    return { backendUrl: parsed.backendUrl.replace(/\/$/, "") };
  } catch (error) {
    warnOnce(`no backend: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
