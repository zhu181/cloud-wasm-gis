import { useEffect, useRef, useState } from "react";
import { discoverBackend, type BackendConfig } from "./backend-config.ts";
import { LoginPanel } from "./LoginPanel.tsx";

const milestones = [
  {
    id: "M1",
    title: "Star chain",
    detail: "bbox → STAC → Sentinel-2 COG → local NDVI → render",
    status: "in progress",
  },
  {
    id: "M2",
    title: "Custom WASI plugin",
    detail: "drop a .wasm, run it through browser_wasi_shim, show the result",
    status: "specified later",
  },
  {
    id: "M3",
    title: "openEO job",
    detail: "batch job on CDSE, results back as a STAC Item",
    status: "specified later",
  },
];

export default function App() {
  const [backend, setBackend] = useState<BackendConfig | null>(null);
  const tokenRef = useRef<string | null>(null); // memory only: never localStorage, never a log

  useEffect(() => {
    let alive = true;
    void discoverBackend(import.meta.env.BASE_URL).then((config) => {
      if (alive) setBackend(config);
    });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <main className="app">
      <header>
        <h1>Cloud WASM GIS</h1>
        <p className="tagline">
          A single page that turns a bbox into a Sentinel-2 scene, computes NDVI locally in
          WebAssembly, and renders it on the GPU. No backend, no API key.
        </p>
      </header>

      <section aria-labelledby="milestones-heading">
        <h2 id="milestones-heading">Milestones</h2>
        <ul className="milestones">
          {milestones.map((milestone) => (
            <li key={milestone.id} data-status={milestone.status}>
              <span className="id">{milestone.id}</span>
              <div>
                <strong>{milestone.title}</strong>
                <span className="detail">{milestone.detail}</span>
              </div>
              <span className="status">{milestone.status}</span>
            </li>
          ))}
        </ul>
      </section>

      <LoginPanel
        backend={backend}
        onToken={(token) => {
          tokenRef.current = token;
        }}
      />

      <footer>
        <p>
          Scaffold only — the map, the worker, and the script editor land with M1. Design:{" "}
          <a href="https://github.com/zhu181/cloud-wasm-gis/blob/main/docs/design/frontend-gis-prototype.md">
            docs/design/frontend-gis-prototype.md
          </a>
          .
        </p>
      </footer>
    </main>
  );
}
