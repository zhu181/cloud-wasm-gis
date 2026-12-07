import react from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins } from "vite-plus";

// https://vite.dev/config/
export default defineConfig({
  // The site is served from https://zhu181.github.io/cloud-wasm-gis/ (ADR-0009 covers hosting).
  base: "/cloud-wasm-gis/",
  build: {
    // Top-level await and wasm-bindgen modules; every browser this prototype targets supports it.
    target: "esnext",
  },
  optimizeDeps: {
    // Pre-bundling a wasm-bindgen package breaks its `new URL("*.wasm", import.meta.url)` resolution.
    exclude: ["geolibre-wasm", "@bjorn3/browser_wasi_shim"],
  },
  worker: {
    format: "es",
  },
  server: {
    port: 5173,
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
  plugins: lazyPlugins(() => [react()]),
});
