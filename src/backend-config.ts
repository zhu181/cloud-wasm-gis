// Runtime backend discovery — ADR-0011 / #16.
//
// Discovery is two-stage (docs/thin-backend.md §3): find the backend in
// `<BASE_URL>config.json`, then probe `{backendUrl}/api/health` for a contract
// version. Only a backend that answers both is kept.
//
// The page fetches `<BASE_URL>config.json` at boot. No such file is committed:
// the default `dist/` ships backend-free, which is what the no-backend
// Playwright test asserts. Any failure (non-200, malformed JSON, network error)
// degrades silently to "no backend" with one console.warn — a half-written
// optional backend must never take the page down.

export interface BackendConfig {
  backendUrl: string;
}

/** The `/api/health` contract version this page understands. */
const BACKEND_API_VERSION = 1;
const HEALTH_TIMEOUT_MS = 3000;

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
    const backendUrl = parsed.backendUrl.replace(/\/$/, "");
    const health = await fetch(`${backendUrl}/api/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!health.ok) throw new Error(`health probe returned ${health.status}`);
    const { version } = (await health.json()) as { version?: unknown };
    if (version !== BACKEND_API_VERSION) {
      throw new Error(
        `health probe reported version ${String(version)}, expected ${BACKEND_API_VERSION}`,
      );
    }
    return { backendUrl };
  } catch (error) {
    warnOnce(`no backend: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
