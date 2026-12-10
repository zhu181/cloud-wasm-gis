# Browser-only OAuth is impossible on CDSE: M3 logs in through a pasted device-flow token

Status: **Accepted.** Amends ADR-0007 (which chose CDSE for the cloud chain); the chain stays, but its login leaves the browser.

The prototype promises a static page with no backend and no key. ADR-0007 chose CDSE and flagged two of its constraints as consequences. Both were probed to the end on 2026-12-07. The result is narrower than "the platform is unusable" and wider than a configuration problem: **no browser-only flow exists**, and one non-browser flow does.

**What the probes showed**

| probe | result |
|---|---|
| Own client, SPA/allow-all-origins on, `response_type=code` | `Invalid parameter: redirect_uri` — so the SPA flag *does* grant `authorization_code` |
| Own client, `POST /auth/device` | `{"error":"unauthorized_client"}` — no device grant |
| Default client `sh-b1c3a958-…`, `POST /auth/device` with `Origin: https://editor.openeo.org` | `200` + `user_code` |
| Default client, same request with `Origin: https://zhu181.github.io` | `403 {"error":"Invalid origin"}` |
| Dynamic client registration (`registration_endpoint` exists in the discovery document) | `403 insufficient_scope`, `Policy 'Trusted Hosts' rejected request`; with an `Origin` header, `403 Invalid origin` |
| Own client, CORS preflight from the Pages origin | `200`, origin echoed — the allow-all-origins flag did take effect |
| Control: default client with its own documented redirect URIs (`http://localhost:1410/`, `https://editor.openeo.org/`) | `Invalid parameter: redirect_uri` for both |

Read together: the dashboard grants the code flow but exposes **no redirect-URI field**; dynamic registration is closed; and the origin whitelist is **per client**, so the client that supports the device grant (the openEO default client) refuses our origin while the client that accepts our origin has no device grant. There is no pair of flags that yields a browser login.

**Decision**

M3 keeps the openEO chain and gets a **manual token bridge**:

1. Once per session, the user runs a terminal command (curl or a ~30-line Node script) that performs the **device-code grant** against the default public client, prints `verification_uri` and `user_code`, the user approves in a browser, and the command prints an access token.
2. The token is pasted into the prototype. It lives in memory only — never `localStorage`, never a URL, never a repo file, never a build artifact.
3. `ctx.openeo.connect(accessToken)` takes that token; the app never performs OAuth, and the script never sees the token.

Why this is acceptable where a client secret is not: a device-flow access token belongs to the **user's** account (their credits, their jobs), expires in minutes-to-hours, and is supplied per session by the person whose account it is. A `client_credentials` secret would be a downloadable credential belonging to an account nobody chose to hand out.

**Considered and rejected**

- **Streamed compute instead of the cloud chain**: technically clean and needs no account (`CogStream` windowed reads over the CORS-open Element84 assets), but it does not prove a cloud job, and the user chose to keep the chain and accept one manual step. It stays available as the fallback if the bridge proves annoying in practice.
- **Sentinel Hub Processing API**: same client-credentials secret problem, same dashboard.
- **Google Earth Engine**: no anonymous browser auth; needs a cloud project and typically a service account.
- **Microsoft Planetary Computer**: compute is JupyterHub; assets need short-lived SAS that is not CORS-readable.
- **Other openEO backends**: unreachable or redirect-only from here (`openeo.vito.be` 301, `openeo.eurac.edu` 302, `openeo.eodc.eu` and `openeo.cloud` connect timeout, `openeo.creo.vito.be` NXDOMAIN), and they all want the same redirect-capable client.
- **`items11/{user_base64}/{secure_key}` for result bytes**: resolved by #14 (2026-12-08) — the route serves STAC Items, not bytes; plain whole-file GETs of presigned result assets are CORS-readable, and windowed reads go through the optional proxy (see `research/cdse-result-bytes.md`).

**Addendum, 2026-12-10: the password grant is available, and still not used**

Asked directly whether username/password could replace the device flow, the token endpoint was probed again.
It is not unavailable — it is deliberately declined:

| probe (against `…/realms/CDSE/protocol/openid-connect/token`) | result |
|---|---|
| `grant_type=password`, client `sh-b1c3a958-…` (the device flow's client) | `400 unauthorized_client` — *"Client not allowed for direct access grants"* |
| `grant_type=password`, client `cdse-public` | `400 invalid_grant` — *"Invalid user credentials"*, i.e. credential checking is reached |
| CORS preflight from `https://zhu181.github.io` | `200`, origin echoed, `access-control-allow-credentials: true` |

So the flow exists on a *different* client, and the page could perform it with no backend at all. Three reasons it
stays out:

1. **It replaces a scoped, revocable, 8-hour credential with the account password.** The page holds the token in
   memory by design; putting a password there makes every dependency (Monaco, MapLibre, the geolibre wasm)
   a path to it, and the whole "no backend, no key" posture exists to avoid exactly that class of secret.
2. **It cannot serve accounts with MFA.** ROPC has no second factor; the device flow's approval happens inside a
   real browser session, so MFA works there.
3. **It is on its way out.** OAuth 2.1 removed the password grant and Keycloak deprecates it — a login wired to it
   can be switched off server-side with no change on our side.

The friction argument is also weaker than it looks: one broker click plus one approval tab costs about what a
password-manager autofill costs, and is one interaction *fewer* for anyone who types. If the session length is the
real complaint, the response already carries a `refresh_token` — refreshing in memory is the lever, and it needs no
password. A password grant done server-side (the thin backend posting it to CDSE, exchanging and discarding it) is a
tool for scripts, not a login, and would be a new ADR.

**Consequences**

- `ctx.openeo.connect(token)` is token-in, not OAuth-in; that is a `ctx` surface change (issue #8 owns the wording).
- The zero-step promise is amended: "no backend, no key" holds; "no manual step" does not, for M3 only.
- The login runbook is user-facing documentation, not app code: the app shows a paste box and an error if the token expiry is in the past.
- Reviving browser OAuth is a new ADR, and only if CDSE exposes redirect-URI registration or opens dynamic registration.
- A `password`-grant login was measured and declined on 2026-12-10 (addendum above); re-open the question only for a
  script/tooling need, and then server-side.
