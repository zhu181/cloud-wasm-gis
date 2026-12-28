// Security headers for the single public origin (ADR-0018, #72).
//
// One origin serves the page, the static assets and `/api/*`, so one header set
// covers everything. The policy is written against what the page actually
// does, not a wish list: MapLibre needs blob:/data: tiles and inline styles,
// the worker is a module worker served from the same origin, and the app talks
// to Earth Search (S3 + STAC), Planetary Computer and — behind the optional
// backend — CDSE. Everything else is refused, which is the point: a
// supply-chain compromise that manages to run script cannot phone home.
//
// The honest claim (#72) is "hardened origin + trusted code, disclosed at every
// boundary" — this file is the "hardened origin" half. It is deliberately not a
// sandbox for Scripts or Plugins, which run as the user's own code.

/** Hosts the page legitimately fetches from. Kept next to the CSP so the two
 *  cannot drift: adding a data source means adding it here and in `connect-src`. */
export const DATA_ORIGINS = [
  "https://earth-search.aws.element84.com",
  "https://e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com",
  "https://sentinel-cogs.s3.us-west-2.amazonaws.com",
  "https://planetarycomputer.microsoft.com",
  "https://sentinel2l2a01.blob.core.windows.net",
  "https://catalogue.dataspace.copernicus.eu",
  "https://download.dataspace.copernicus.eu",
  "https://openeo.dataspace.copernicus.eu",
  "https://services.sentinel-hub.com",
] as const;

/** Basemap tile hosts (src/map/basemaps.ts). These load as raster tiles, so they
 *  belong in `img-src` — MapLibre fetches them, and without the allowance the
 *  map renders blank (caught by the end-to-end probe, not by review: the first
 *  draft of this file omitted them and the browser refused every tile). */
export const BASEMAP_ORIGINS = [
  "https://webst01.is.autonavi.com",
  "https://webst02.is.autonavi.com",
  "https://webst03.is.autonavi.com",
  "https://webst04.is.autonavi.com",
  "https://server.arcgisonline.com",
  "https://tiles.maps.eox.at",
  "https://tile.openstreetmap.org",
] as const;

const SELF = "'self'";

/** `Content-Security-Policy` for a page or worker document.
 *
 *  Two directives are load-bearing and were verified in Chromium rather than
 *  assumed (#72):
 *
 *  - `'wasm-unsafe-eval'` on the **main thread**: the COG decoder and the
 *    MapLibre deck layers compile WebAssembly there. Without it
 *    `WebAssembly.compile` is blocked (measured: "WASM_BLOCKED").
 *  - `'unsafe-eval'` on the **sandbox worker only**: Scripts run via
 *    `new Function` (ADR-0006), and a module worker *inherits* the document
 *    policy — so the document cannot carry `'unsafe-eval'` and the worker must
 *    carry it. A worker's own CSP header overrides the inherited one
 *    (measured: the same worker says EVAL_BLOCKED under the document policy and
 *    EVAL_OK when served with its own `'unsafe-eval'`). That is the split this
 *    file implements: the document gets the strict policy, the worker script
 *    gets `workerContentSecurityPolicy()`.
 *
 *  So the honest claim holds: the main thread cannot eval, and only the one
 *  document that exists to run user Scripts can.
 */
export function contentSecurityPolicy(backendOrigin?: string | null): string {
  const connect = [
    SELF,
    ...DATA_ORIGINS,
    // The optional backend is same-origin in production; a cross-origin dev
    // backend (BACKEND_URL) is allowed explicitly when configured.
    ...(backendOrigin === undefined || backendOrigin === null || backendOrigin === ""
      ? []
      : [backendOrigin]),
  ];
  return [
    "default-src 'self'",
    // `'wasm-unsafe-eval'` only — the main thread compiles wasm, and cannot eval.
    `script-src ${SELF} 'wasm-unsafe-eval'`,
    `style-src ${SELF} 'unsafe-inline'`,
    // Scene thumbnails (LayerPanel) are `<img src>` straight from the data
    // origins, so img-src carries them as well as the basemaps.
    `img-src ${SELF} blob: data: ${[...BASEMAP_ORIGINS, ...DATA_ORIGINS].join(" ")}`,
    `font-src ${SELF} data:`,
    // Basemap tiles are also fetched through `connect-src` on some MapLibre
    // paths (the worker-backed raster source), so both lists carry them.
    // `blob:` is load-bearing: MapLibre's image source (ctx.map PNG layers)
    // fetches its blob: URL through XHR, which is checked against connect-src
    // — without it the layer is listed as visible and nothing draws. Verified
    // in Chromium: "Fetch API cannot load blob:… Refused to connect because it
    // violates the document's Content Security Policy."
    `connect-src ${[...connect, ...BASEMAP_ORIGINS, "blob:", "data:"].join(" ")}`,
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

/** `Content-Security-Policy` for the sandbox worker document (ADR-0006).
 *
 *  This is the one place in the app allowed to eval: `new Function("ctx", code)`
 *  *is* the feature. It is not a relaxation of the origin's policy — it is the
 *  policy for the document that runs the user's own trusted code, and the
 *  document policy keeps the main thread clean. `connect-src` stays restricted
 *  to the data origins because Scripts do their I/O through `ctx`, which
 *  fetches from exactly those hosts. */
export function workerContentSecurityPolicy(backendOrigin?: string | null): string {
  return contentSecurityPolicy(backendOrigin).replace(
    `script-src ${SELF} 'wasm-unsafe-eval'`,
    `script-src ${SELF} 'wasm-unsafe-eval' 'unsafe-eval'`,
  );
}

/** Headers that are not the CSP. `Cross-Origin-Opener-Policy` is
 *  `same-origin` so a popup cannot retain a window handle; COEP is deliberately
 *  *absent* — `require-corp` would break the CORS-less S3 tiles MapLibre loads,
 *  and the page needs no cross-origin isolation (no SharedArrayBuffer). */
export function securityHeaders(options: {
  /** `true` for the HTML document, whose inline bootstrap must be hashed or
   *  nonce-free; the SPA shell is served as-is, so keep the policy identical. */
  backendOrigin?: string | null;
}): Record<string, string> {
  return {
    "Content-Security-Policy": contentSecurityPolicy(options.backendOrigin),
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  };
}

/** The one document whose CSP is relaxed to permit `eval`: the sandbox worker
 *  (ADR-0006). The build emits it as `/assets/script-worker-<hash>.js` —
 *  confirmed in the built client (`new Worker(new URL("/assets/script-worker-
 *  DZJ8olI-.js", …), { type: "module" })`). Deliberately narrow: Monaco's
 *  `css.worker-*.js` / `editor.worker-*.js` are plain bundles and keep the
 *  strict policy. */
export function isWorkerScriptPath(pathname: string): boolean {
  return /(?:^|\/)script-worker-[^/]+\.js$/.test(pathname);
}

/** Applies the header set to a response without disturbing its body or its own
 *  headers (an upstream `Content-Type` must survive, or bytes stop being bytes).
 *  The policy depends on *what is being served*: the sandbox worker gets the
 *  eval-permitting policy, everything else the strict one. */
export function withSecurityHeaders(
  response: Response,
  options: { backendOrigin?: string | null; pathname?: string } = {},
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders(options))) {
    headers.set(name, value);
  }
  if (options.pathname !== undefined && isWorkerScriptPath(options.pathname)) {
    headers.set("Content-Security-Policy", workerContentSecurityPolicy(options.backendOrigin));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
