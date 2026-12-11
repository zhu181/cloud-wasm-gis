// The AI consent gate (docs/design/ai-tools.md §3): one pure decision, made
// before any network call, and reported as data — never as a throw.
//
// "No key, no request" also means: if the deployment has no proxy, the gate
// says so instead of letting the fetch fail in a console.

/** Every way the gate can say no (docs/ctx-api.md §5b `reason`). */
export type AiReason =
  | "disabled" // a deployment switched AI off
  | "not-configured" // no backend proxy is configured
  | "insecure-origin" // a plan may carry a bbox; LAN http does not qualify
  | "no-consent"; // this session never said yes

export interface AiPolicyInput {
  /** `self.location.origin`. */
  origin: string;
  /** From backend-config.json (ADR-0011); null when nothing was discovered. */
  backendUrl: string | null;
  /** The session's consent, from `readConsent()`. */
  consented: boolean;
  /** Deployment kill switch; defaults to true. */
  enabled?: boolean;
}

export type AiPolicy = { allowed: true } | { allowed: false; reason: AiReason };

const CONSENT_KEY = "cloud-wasm-gis.ai-consent";

/** A secure context is https, or http on a loopback host (dev servers). */
export function isSecureOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // an unparseable origin is not a secure one
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

/** The order is the spec: disabled → not-configured → insecure-origin → no-consent. */
export function evaluateAi(input: AiPolicyInput): AiPolicy {
  if (input.enabled === false) return { allowed: false, reason: "disabled" };
  if (input.backendUrl === null || input.backendUrl.trim() === "") {
    return { allowed: false, reason: "not-configured" };
  }
  if (!isSecureOrigin(input.origin)) return { allowed: false, reason: "insecure-origin" };
  if (!input.consented) return { allowed: false, reason: "no-consent" };
  return { allowed: true };
}

/** Session consent, not a cookie: closing the tab withdraws it. */
export function readConsent(): boolean {
  try {
    return sessionStorage.getItem(CONSENT_KEY) === "1";
  } catch {
    return false; // storage disabled: treat as "no"
  }
}

export function setConsent(given: boolean): void {
  try {
    if (given) sessionStorage.setItem(CONSENT_KEY, "1");
    else sessionStorage.removeItem(CONSENT_KEY);
  } catch {
    // Nothing to do: the next read returns false, which is the safe answer.
  }
}
