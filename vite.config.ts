import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import react from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins } from "vite-plus";
import type { Plugin } from "vite-plus";
import backend from "./server/backend.ts";

// Thin backend, local slice (ADR-0011 / #16): a dev-only middleware wrapping the
// Workers-shaped handler. Build output is unaffected — `vp build` ships no
// backend, which is what the no-backend Playwright test asserts by construction.

function readBody(req: import("node:http").IncomingMessage): Promise<Uint8Array | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(new Uint8Array(chunk)));
    req.on("error", reject);
    req.on("end", () => resolve(chunks.length > 0 ? concat(chunks) : undefined));
  });
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function thinBackend(): Plugin {
  return {
    name: "thin-backend",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url) return next();
        const pathname = new URL(req.url, "http://localhost").pathname;
        // The page asks for `${BASE_URL}config.json` (vite `base` is not "/");
        // accept the base-less spelling too so a hand-typed URL behaves.
        const base = server.config.base.replace(/\/$/, "");
        if (
          (pathname === "/config.json" || pathname === `${base}/config.json`) &&
          !existsSync(resolve("public/config.json"))
        ) {
          // Without this, Vite's SPA fallback answers config.json with index.html
          // and discovery warns about unparsable JSON. A real 404 is what the
          // deployed page sees (docs/thin-backend.md §3).
          res.statusCode = 404;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "no backend configured" }));
          return;
        }
        if (!pathname.startsWith("/api/")) {
          return next();
        }
        try {
          const body = await readBody(req);
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (
              typeof value === "string" &&
              !["host", "connection", "content-length"].includes(name)
            ) {
              headers.set(name, value);
            }
          }
          const request = new Request(`http://localhost${req.url}`, {
            method: req.method,
            headers,
            body: body ? Buffer.from(body) : null,
          });
          const response = await backend.fetch(request);
          res.statusCode = response.status;
          response.headers.forEach((value, name) => {
            if (name !== "transfer-encoding") res.setHeader(name, value);
          });
          if (response.body === null) {
            res.end();
          } else {
            Readable.fromWeb(response.body as NodeWebReadableStream).pipe(res);
          }
        } catch (error) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: String(error) }));
        }
      });
    },
  };
}

// The app's semver (ADR-0020), injected at build time so the About line cannot
// disagree with package.json. `__APP_VERSION__` is typed in src/env.d.ts.
const APP_VERSION = (
  JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }
).version;

// https://vite.dev/config/
export default defineConfig({
  // The site is served from its own origin, https://gis.zhu12345.us.ci/ (ADR-0018).
  base: "/",
  define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
  build: {
    // Top-level await and wasm-bindgen modules; every browser this prototype targets supports it.
    target: "esnext",
  },
  optimizeDeps: {
    // Pre-bundling a wasm-bindgen package breaks its `new URL("*.wasm", import.meta.url)` resolution.
    exclude: ["geolibre-wasm", "@bjorn3/browser_wasi_shim", "maplibre-gl"],
  },
  worker: {
    format: "es",
    // Worker bundles must not share chunks with the app bundle: a shared chunk
    // drags app code (React, MapLibre) into the worker, whose top-level DOM
    // access then fails the worker at load — Monaco reports it as
    // "Worker failed to load" and the page logs an error.
    rolldownOptions: {
      output: { codeSplitting: false },
    },
  },
  server: {
    port: 5173,
  },
  test: {
    // *.spec.ts files belong to Playwright (`vp exec playwright test`), not vitest.
    // Without this, `vp test run` sweeps tests/smoke.spec.ts in and fails the suite.
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    exclude: ["**/*.spec.ts", "**/node_modules/**"],
  },
  fmt: {},
  lint: {
    plugins: ["react", "typescript", "oxc"],
    rules: {
      "react/rules-of-hooks": "error",
      "react/only-export-components": [
        "warn",
        {
          allowConstantExport: true,
        },
      ],
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
  plugins: lazyPlugins(() => [react(), thinBackend()]),
});
