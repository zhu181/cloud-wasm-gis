// Throwaway measurement config: bundles ONLY the spike's import graph so the
// "bytes added to the bundle" number in the cost table reflects the spike path.
//   npx vite build --config spike/byte-to-layer/size.config.mjs
import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/cloud-wasm-gis/",
  // geotiff.js's decoder chain contains top-level await → ES worker output.
  worker: { format: "es" },
  build: {
    outDir: resolve(__dirname, "../../.spike-tmp/size-dist"),
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(__dirname, "main.ts"),
    },
  },
});
