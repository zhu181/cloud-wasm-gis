import { useCallback, useEffect, useRef, useState } from "react";
import type { BackendConfig } from "../backend-config.ts";
import { isTokenExpired, normalizePastedToken } from "../token.ts";

// Login panel — ADR-0010 (paste box, always available) + ADR-0011 (broker button
// when a backend is configured). The token lands in the parent's memory and is
// never written to storage, a URL, a log, or the console.

interface DeviceGrant {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  interval: number;
  expires_in?: number;
  code_verifier: string;
}

type LoginState =
  | { phase: "idle" }
  | { phase: "approving"; grant: DeviceGrant }
  | { phase: "connected"; via: "broker" | "paste" }
  | { phase: "error"; message: string };

interface Props {
  backend: BackendConfig | null;
  onToken: (token: string) => void;
}

export function LoginPanel({ backend, onToken }: Props) {
  const [state, setState] = useState<LoginState>({ phase: "idle" });
  const [pasted, setPasted] = useState("");
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (pollTimer.current !== null) clearTimeout(pollTimer.current);
    },
    [],
  );

  const startBrokerLogin = useCallback(() => {
    if (backend === null) return;
    setState({ phase: "idle" });
    fetch(`${backend.backendUrl}/api/device/start`, { method: "POST" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`device start failed (${response.status})`);
        const grant = (await response.json()) as DeviceGrant;
        if (!grant.device_code || !grant.user_code || !grant.verification_uri) {
          throw new Error("device start response missing fields");
        }
        setState({ phase: "approving", grant });
        poll(pollTimer, backend.backendUrl, grant, grant.interval, onToken, setState);
      })
      .catch((error: unknown) => {
        setState({
          phase: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }, [backend, onToken]);

  const usePastedToken = useCallback(() => {
    const token = normalizePastedToken(pasted);
    if (token === "") return;
    setPasted("");
    // Refuse an already-expired token up front (runbook step 4) rather than
    // letting the first request fail with an opaque 401.
    if (isTokenExpired(token)) {
      setState({
        phase: "error",
        message:
          "That token is already expired. Re-run the device-flow command and paste the new one.",
      });
      return;
    }
    setState({ phase: "connected", via: "paste" });
    onToken(token);
  }, [pasted, onToken]);

  return (
    <section aria-labelledby="login-heading">
      <h2 id="login-heading">Sentinel data access</h2>
      {state.phase === "connected" && (
        <p data-testid="connected-note">
          Connected — the token lives in memory for this session only.
        </p>
      )}
      {state.phase === "error" && (
        <p role="alert" data-testid="login-error">
          {state.message}
        </p>
      )}
      {backend !== null && state.phase !== "connected" && (
        <p>
          <button type="button" onClick={startBrokerLogin} disabled={state.phase === "approving"}>
            Log in with Copernicus
          </button>
        </p>
      )}
      {state.phase === "approving" && (
        <p data-testid="approval-prompt">
          Approve the request at{" "}
          <a
            href={state.grant.verification_uri_complete ?? state.grant.verification_uri}
            target="_blank"
            rel="noreferrer"
          >
            {state.grant.verification_uri}
          </a>{" "}
          with code <code>{state.grant.user_code}</code>. Waiting for approval…
        </p>
      )}
      <details>
        <summary>Paste a token instead</summary>
        <p>
          Run the device-flow commands from{" "}
          <a
            href="https://github.com/zhu181/cloud-wasm-gis/blob/main/docs/openeo-device-login.md"
            target="_blank"
            rel="noreferrer"
          >
            the runbook
          </a>{" "}
          in a terminal and paste the access token here. It is held in memory only.
        </p>
        <label>
          Access token{" "}
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
          />
        </label>{" "}
        <button type="button" onClick={usePastedToken} disabled={pasted.trim() === ""}>
          Use token
        </button>
      </details>
    </section>
  );
}

function poll(
  pollTimer: { current: ReturnType<typeof setTimeout> | null },
  backendUrl: string,
  grant: DeviceGrant,
  intervalSeconds: number,
  onToken: (token: string) => void,
  setState: (state: LoginState) => void,
): void {
  pollTimer.current = setTimeout(async () => {
    let interval = intervalSeconds;
    try {
      const response = await fetch(`${backendUrl}/api/device/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_code: grant.device_code,
          code_verifier: grant.code_verifier,
        }),
      });
      const payload = (await response.json()) as {
        error?: string;
        error_description?: string;
        access_token?: string;
      };
      if (response.ok && typeof payload.access_token === "string") {
        setState({ phase: "connected", via: "broker" });
        onToken(payload.access_token); // memory only: never logged, never stored
        return;
      }
      if (payload.error === "slow_down") interval += 5;
      if (payload.error !== "authorization_pending" && payload.error !== "slow_down") {
        throw new Error(
          payload.error_description ?? payload.error ?? `token poll failed (${response.status})`,
        );
      }
    } catch (error) {
      setState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    poll(pollTimer, backendUrl, grant, interval, onToken, setState);
  }, intervalSeconds * 1000);
}
