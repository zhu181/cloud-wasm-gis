// Throwaway spike worker for #10 — never merged into src/.
//
// Simulates the resident-worker half of the byte→layer path: the STAC Item is
// fetched, the COG asset is fetched whole into an ArrayBuffer, and the buffer
// is TRANSFERRED (zero-copy, no SharedArrayBuffer / crossOriginIsolated) to
// the main thread, which the COGLayer path requires.

// Scene tile 28RDR over Gran Canaria (Element84 Earth Search v1, sentinel-2-c1-l2a).
const ITEM_ID = "S2A_T28RDR_20240730T113530_L2A";
const ASSET_KEY: Record<string, string> = {
  SCL: "scl", // 20 m scene classification, ~145 KiB
  B01: "coastal", // 60 m uint16, ~2.1 MiB
};

export type WorkerRequest = { key: string };

export type WorkerResponse =
  | {
      ok: true;
      buffer: ArrayBuffer;
      bytes: number;
      href: string;
      bbox: [number, number, number, number];
      itemFetchMs: number;
      cogFetchMs: number;
      totalMs: number;
    }
  | { ok: false; error: string };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
};

scope.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const t0 = performance.now();
  try {
    const assetKey = ASSET_KEY[e.data.key] ?? ASSET_KEY.SCL;
    const itemUrl = `https://earth-search.aws.element84.com/v1/collections/sentinel-2-c1-l2a/items/${ITEM_ID}`;
    const tItem0 = performance.now();
    const item = (await (await fetch(itemUrl)).json()) as {
      bbox: [number, number, number, number];
      assets: Record<string, { href: string }>;
    };
    const itemFetchMs = performance.now() - tItem0;
    const href = item.assets[assetKey].href;
    const tCog0 = performance.now();
    const res = await fetch(href);
    if (!res.ok) throw new Error(`COG fetch HTTP ${res.status}`);
    const buffer = await res.arrayBuffer();
    const cogFetchMs = performance.now() - tCog0;
    // Transfer: the worker loses the bytes (single-shot spike, cache not needed).
    scope.postMessage(
      {
        ok: true,
        buffer,
        bytes: buffer.byteLength,
        href,
        bbox: item.bbox,
        itemFetchMs,
        cogFetchMs,
        totalMs: performance.now() - t0,
      },
      [buffer],
    );
  } catch (err) {
    scope.postMessage({ ok: false, error: String(err) });
  }
};
