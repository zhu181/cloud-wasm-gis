# Artifacts are a layer's own bytes, exported from the page

Status: **Accepted.** (2026-12-13)

Issue #36 asks for three exports: a layer as PNG, raster bytes, and the STAC Items a search
returned. The surprising finding is that **none of them has to be produced** — all three already
reach the main thread and are then thrown away or left unpublished. The PNG `ArrayBuffer` is
dropped the moment its blob URL is created (and the URL is never revoked); a COG's bytes are kept
only because deck.gl needs them; the provenance `Item` on each `layer` message is reduced to a badge
and discarded; a search's `Item`s sit in React state with no way out. So the real question was never
*how do we produce artifacts* but **who owns them and how do they leave**.

## Decision

1. **The main thread owns artifacts.** A registry keyed by layer (and by the current search result)
   is fed by messages that already exist: a `layer` message carries payload bytes plus its
   provenance `Item`; the `{ kind: "stac-items" }` log carries a search's `Item`s. There is no
   `ctx.export(...)`, no worker-side registry, and no new `artifact` message in v1.
2. **An artifact's lifetime is its layer's.** Bytes are retained while the layer is on the map,
   released when it is dropped, and never persisted — a reload starts empty, like every other piece
   of Run state. A PNG layer keeps the encoded `ArrayBuffer` instead of discarding it; a removed
   layer revokes its object URL, which today leaks.
3. **Export is the browser's file save**, not an application feature: `Blob` + object URL +
   `download`, named `<slug(layer name)>-<first 8 of runId>.<png|tif|json>`, one file per action,
   no zip and no bulk in v1. The control sits where the artifact already is — the Layers row and the
   Scenes summary — because ADR-0017 §4 rules out a new panel and the run rail is a log, not an
   inventory.
4. **STAC exports keep the pinned container.** The Scenes panel exports the current search as a
   STAC `ItemCollection` (`{ type: "FeatureCollection", items, matched, next? }`); a layer row
   exports its provenance `Item`. Both are serialised as they arrived, so ADR-0005 provenance and
   asset hrefs survive untouched.
5. **Agents get descriptors and one fetch tool.** A Run's outcome gains
   `artifacts: { name, kind, mime, bytes, layerId? }[]`, and a third agent tool
   `get_artifact({ runId?, name, kind? })` returns base64 bytes below 4 MiB and an explicit error naming
   the size above it. `kind` disambiguates a layer's raster from its same-named provenance Item; omitting
   `runId` means the most recent Run that registered at least one artifact. This amends ADR-0017's "exactly
   two tools". The cap defaults to 4 MiB and is injectable for tests; the page reads a test-only
   `?maxArtifactBytes=` query parameter into `registerAgentTools(bridge, { maxArtifactBytes })`, so an e2e
   test drives the real page/MCP surface over the seam instead of only a unit test.

## Why not a `ctx.export` API

The script already names its artifacts: every layer it draws *is* one, and a search it runs already
produces the other. A `ctx.export(name, bytes, { mime })` would be a second, script-visible path to
the same bytes — duplicating what `addLayer` does — and it would grow the pinned `ctx` surface that
ADR-0017 §1 kept deliberately small. It would also let a script export things the page cannot show,
which drags in a memory story nothing in #36 needs: the 512 MiB check is per payload, not a running
total. If a non-visual artifact is ever required, the additive shape is an `artifact` message the
worker posts and the main thread registers — a new entry in the registry, not a new owner.

## Why not worker-owned artifacts

The worker is the producer but a poor owner: it dies when the Run settles or the tab closes, and a
registry there would need its own lifetime rules for things the user expects to keep looking at. The
page is already the durable side of every artifact it shows.

## Consequences

- Memory now includes retained PNG bytes, not just the blob the browser was holding anyway. That is
  bounded by what the page lets a script produce (the 512 MiB per-payload budget), and a dropped
  layer returns it.
- The missing transfer list on worker→main messages (#38) makes this copy visible: today every layer
  payload is structured-cloned on arrival. Export works regardless, but #38 should land soon.
- "Export raster bytes" means bytes a script already holds — a COG it drew, `load().data`. Turning a
  window into GeoTIFF needs `writeCOG`, which is documented but unimplemented (#37) and out of scope.
- Multiple artifacts can share a name within a run. Two layers named the same get `-2`, `-3` suffixes,
  mirroring the layer ids agents already receive; a layer's raster and its provenance Item keep the same
  `name` because their filenames differ by extension, and `get_artifact`'s `kind` picks one.
