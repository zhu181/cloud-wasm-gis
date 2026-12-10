#!/usr/bin/env node
/**
 * Get a CDSE access token with the device-code grant — the runbook's one command.
 *
 *   node scripts/openeo-token.mjs                  # prints the token on stdout
 *   node scripts/openeo-token.mjs --quiet           # …and nothing else on stdout
 *   node scripts/openeo-token.mjs --json            # the whole token response
 *   OPENEO_ACCESS_TOKEN=$(node scripts/openeo-token.mjs --quiet) \
 *     npx vp exec playwright test tests/openeo-chain.spec.ts
 *
 * docs/openeo-device-login.md explains why this is a terminal step at all
 * (ADR-0010: CDSE offers no browser-only flow for this origin). The token is
 * printed once and never written to disk; the PKCE verifier stays in this
 * process's memory.
 *
 * Why the parameters look the way they do:
 * - `client_id` is the openEO default public client. Its own Keycloak client is
 *   the only one CDSE lets start a device grant (`sh-…` answers
 *   `unauthorized_client` for everything else, and our own client has no
 *   redirect-URI field at all — ADR-0010's probe table).
 * - `code_challenge_method=S256` is mandatory; the endpoint answers
 *   `Missing parameter: code_challenge_method` without it.
 * - `scope="openid email"` is what the openEO client is configured for; the
 *   token's `exp` is 8 h, and M3 treats expiry as "paste again", not "refresh".
 *
 * Exit codes: 0 token printed, 1 anything else (denied, expired, timed out,
 * network). Errors go to stderr so `--quiet` stays pipeable.
 */

import { createHash, randomBytes } from "node:crypto";

const ISSUER = "https://identity.dataspace.copernicus.eu/auth/realms/CDSE";
const CLIENT_ID = "sh-b1c3a958-52d4-40fe-a333-153595d1c71e";
const DEFAULT_SCOPE = "openid email";

const HELP = `Usage: node scripts/openeo-token.mjs [options]

Approves a CDSE login in your browser and prints an openEO access token.

Options:
  --quiet            print only the token (nothing else on stdout)
  --json             print the full token response instead of the raw token
  --scope <scopes>   OAuth scopes (default: "${DEFAULT_SCOPE}")
  --timeout <secs>   give up after N seconds (default: the grant's expires_in)
  --help             this text

The token belongs to your CDSE account; it is never written to disk.`;

const base64url = (buffer) => Buffer.from(buffer).toString("base64url");

function parseArgs(argv) {
  const options = { quiet: false, json: false, scope: DEFAULT_SCOPE, timeout: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { ...options, help: true };
    else if (arg === "--quiet" || arg === "-q") options.quiet = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--scope" || arg === "--timeout") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      if (arg === "--scope") options.scope = value;
      else {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0)
          throw new Error("--timeout needs a number of seconds");
        options.timeout = seconds;
      }
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

async function post(path, fields) {
  const response = await fetch(`${ISSUER}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${path} answered ${response.status} with non-JSON: ${text.slice(0, 200)}`);
  }
  return { status: response.status, ok: response.ok, body };
}

const say = (message) => process.stderr.write(`${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }

  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());

  const started = await post("/protocol/openid-connect/auth/device", {
    client_id: CLIENT_ID,
    scope: options.scope,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (!started.ok || typeof started.body.device_code !== "string") {
    say(`Device grant refused (${started.status}): ${JSON.stringify(started.body)}`);
    return 1;
  }

  const grant = started.body;
  const url = grant.verification_uri_complete ?? grant.verification_uri;
  say(`\nApprove this login in a browser (expires in ${grant.expires_in ?? 600} s):\n`);
  say(`  ${url}`);
  if (typeof grant.user_code === "string") say(`\n  code: ${grant.user_code}`);
  say(`\nWaiting for approval… (Ctrl-C to give up)\n`);

  let interval = typeof grant.interval === "number" && grant.interval > 0 ? grant.interval : 5;
  const deadline = Date.now() + (options.timeout ?? grant.expires_in ?? 600) * 1000;

  for (;;) {
    if (Date.now() > deadline) {
      say("Timed out waiting for approval — run the command again.");
      return 1;
    }
    await sleep(interval * 1000);

    const polled = await post("/protocol/openid-connect/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: grant.device_code,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    });

    if (polled.ok && typeof polled.body.access_token === "string") {
      const expiresIn = polled.body.expires_in;
      const until = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : "unknown";
      say(`\nApproved. Token valid until ${until}.`);
      if (!options.quiet) {
        say("Paste it into the page's login panel (see docs/openeo-device-login.md).\n");
      }
      if (options.json) process.stdout.write(`${JSON.stringify(polled.body, null, 2)}\n`);
      else process.stdout.write(`${polled.body.access_token}\n`);
      return 0;
    }

    const error = polled.body.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      // CDSE asks for more space between polls; it never asks for less.
      interval += 5;
      continue;
    }
    if (error === "access_denied") {
      say("\nThe login was denied in the browser — nothing was issued.");
      return 1;
    }
    if (error === "expired_token") {
      say("\nThe device code expired before approval — run the command again.");
      return 1;
    }
    say(
      `\nToken exchange failed (${polled.status}): ${polled.body.error_description ?? error ?? "unknown error"}`,
    );
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    say(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
