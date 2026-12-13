// The browser's file save (ADR-0019 §3): one Blob, one object URL, one click.
// Nothing here re-encodes or re-fetches — the artifact bytes are the payload.

import { artifactFileName, type Artifact } from "./artifacts.ts";

/**
 * Starts a download and returns the filename the browser is saving. The URL is
 * revoked a moment later, once the browser has taken the blob.
 */
export function saveArtifact(artifact: Artifact): string {
  const filename = artifactFileName(artifact);
  const url = URL.createObjectURL(new Blob([artifact.data], { type: artifact.mime }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return filename;
}
