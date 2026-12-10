# openEO device-login runbook (M3, ADR-0010 / #15)

One manual step per session: run one command in a terminal, approve in a browser, paste the
access token into the page. The token belongs to **your** CDSE account; it lives in
page memory only and is never stored, logged, or sent anywhere but CDSE.

If the app has a backend configured (ADR-0011), the **Log in with Copernicus**
button does all of this for you. This runbook is the always-available fallback.

## 1. Get a token — one command

```sh
node scripts/openeo-token.mjs
```

It starts the device grant with a fresh PKCE pair, prints the approval URL and code, then waits
for you (steps 2–3 happen inside it) and prints the access token. Nothing is written to disk;
the PKCE verifier stays in that process's memory.

| flag | what it does |
|---|---|
| `--quiet` | only the token on stdout, no hints — for scripting |
| `--json` | the whole token response (`access_token`, `expires_in`, `refresh_token`, …) |
| `--scope <scopes>` | OAuth scopes (default `openid email`, what the openEO client is configured for) |
| `--timeout <secs>` | stop waiting after N seconds (default: the grant's `expires_in`, 600) |

Errors go to stderr and the exit code is non-zero (denied, expired, timed out, network), so
`--quiet` stays safe to pipe. Requires Node 18+ (global `fetch`), which the repo already needs.

The same command feeds the live-chain test:

```sh
OPENEO_ACCESS_TOKEN=$(node scripts/openeo-token.mjs --quiet) \
  npx vp exec playwright test tests/openeo-chain.spec.ts
```

## 2. Approve in a browser (within 10 minutes)

The command prints `verification_uri_complete` (which pre-fills the code) and the code itself.
Sign in with your CDSE account, then confirm the code. (A new device login does not invalidate
earlier tokens.) `expires_in: 600` is the approval window, not the token's life.

## 3. Exchange — already done for you

The command polls the token endpoint every `interval` seconds while you approve
(`authorization_pending` → wait; `slow_down` → wait 5 more) and prints the token once CDSE
issues it. The response carries `access_token`, `expires_in: 28800` (8 h), and a
`refresh_token` **that M3 does not use** — the prototype's bridge is deliberately stateless;
an expired session is a fresh paste (or one broker click), not a refresh cycle.

## 3b. The Authorization header (CDSE-specific, easy to get wrong)

The token is **not** sent as a plain `Bearer <access_token>`. CDSE's openEO backend
rejects that with `403 TokenInvalid` even for a perfectly valid Keycloak token
(verified live: realm `userinfo` 200, raw-Bearer `/me` 403). Wrap it in the openEO
OIDC session scheme:

```
Authorization: Bearer oidc/CDSE/<access_token>
```

This is what the openEO Python client does: `OidcBearerAuth(provider_id, access_token)`
composes `oidc/{provider_id}/{access_token}` and the client prefixes `Bearer `. Whatever
composes auth headers in this app — `ctx.openeo.connect` (#8) or the worker — must own
this wrapping; the paste box and the broker both hand over the raw access token.

## 4. Paste into the page

Paste the `access_token` into the login panel (a `Bearer ` prefix is tolerated and
stripped). The page decodes the JWT's `exp` claim and refuses an already-expired token
up front; a token that expires mid-job surfaces as an `OPONEO_AUTH` error and the UI
prompts for a fresh paste — in-flight jobs are not retried silently, because the token
belongs to your account and a silent retry would spend your credits without your say-so.

## Why not username and password?

CDSE's Keycloak does accept a password grant, but only on the `cdse-public` client — not on the
`sh-b1c3a958-…` client this runbook uses (`400 unauthorized_client`, measured 2026-12-10) — and the page must
not hold your account password: that is the whole point of pasting a scoped, revocable, 8-hour token instead
(ADR-0010's addendum has the table and the reasoning). Accounts with MFA cannot use it at all.

## Appendix: the raw requests

`scripts/openeo-token.mjs` is the reference implementation; this is the same exchange by hand,
for debugging. The PKCE pair is per attempt:

```sh
verifier=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
challenge=$(printf %s "$verifier" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
```

```sh
# start — code_challenge_method is mandatory; the endpoint answers
# `Missing parameter: code_challenge_method` without it
curl -s -X POST https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/auth/device \
  -d client_id=sh-b1c3a958-52d4-40fe-a333-153595d1c71e \
  -d scope="openid email" \
  -d code_challenge="$challenge" \
  -d code_challenge_method=S256
# → { device_code, user_code, verification_uri, verification_uri_complete, interval, expires_in: 600 }

# exchange (after approving)
curl -s https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
  -d device_code=<device_code> \
  -d client_id=sh-b1c3a958-52d4-40fe-a333-153595d1c71e \
  -d code_verifier="$verifier"
# → 400 {"error":"authorization_pending"} until approved, then 200 with access_token
```

## Rules the implementation must keep

- The token lives in a JS variable (memory). Never `localStorage`, `sessionStorage`,
  `IndexedDB`, the URL, the console, or a repo file.
- `ctx.openeo.connect(token)` rejects a token whose `exp` is in the past before making
  any request (see `docs/ctx-api.md` §6).
- The runbook is user-facing documentation, not app code.
- The helper script prints the token and forgets it: no file, no shell-history-safe prompt,
  no retry after issuance.
