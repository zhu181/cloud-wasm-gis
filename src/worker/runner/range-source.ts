// Chunked HTTP Range source for @developmentseed/geotiff — the pinned header
// probe of docs/ctx-api.md §3 (256 KiB first read, doubling, capped at 8 MiB)
// implemented as a caching source, so @cogeotiff's many small header reads
// coalesce into a few big ones. Every request asserts a 206: a 200 reply to a
// range request is RANGE_UNSUPPORTED, never a silent full download.

import type { Source } from "@cogeotiff/core";
import { networkError, rangeUnsupported, toCtxError } from "./errors.ts";

const PROBE_FIRST_BYTES = 256 * 1024;
const PROBE_MAX_BYTES = 8 * 1024 * 1024;

export class HttpRangeSource implements Source {
  readonly url: URL;
  readonly metadata: { size?: number } = {};
  private cacheOffset = 0;
  private cache: Uint8Array | null = null;
  private chunkSize = PROBE_FIRST_BYTES;

  constructor(url: string) {
    this.url = new URL(url);
  }

  async fetch(
    offset: number,
    length = this.chunkSize,
    options?: { signal?: AbortSignal },
  ): Promise<ArrayBuffer> {
    const cache = this.cache;
    const cacheEnd = this.cacheOffset + (cache?.length ?? 0);
    if (cache && offset >= this.cacheOffset && offset + length <= cacheEnd) {
      return cache.slice(offset - this.cacheOffset, offset - this.cacheOffset + length)
        .buffer as ArrayBuffer;
    }
    const readLength = Math.max(length, this.chunkSize);
    const end = offset + readLength - 1;
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${offset}-${end}` },
      signal: options?.signal,
    }).catch((e: unknown) => {
      throw toCtxError(e, "NETWORK");
    });
    if (res.status === 200) {
      throw rangeUnsupported(
        `server ignored the Range header for ${this.url.href} (expected 206, got 200)`,
        "the asset host must support HTTP range requests",
      );
    }
    if (!res.ok)
      throw networkError(`HTTP ${res.status} ${res.statusText} fetching ${this.url.href}`);
    const buf = await res.arrayBuffer();
    const contentRange = res.headers.get("content-range"); // "bytes 0-262143/12345678"
    if (contentRange) {
      const total = Number(contentRange.slice(contentRange.lastIndexOf("/") + 1));
      if (Number.isFinite(total) && total > 0) this.metadata.size = total;
    }
    this.cacheOffset = offset;
    this.cache = new Uint8Array(buf);
    this.chunkSize = Math.min(this.chunkSize * 2, PROBE_MAX_BYTES); // 256 KiB → 8 MiB cap
    return buf.slice(0, Math.min(length, buf.byteLength));
  }
}
