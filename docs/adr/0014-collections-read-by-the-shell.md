# The shell reads collection listings directly; items still come from the worker

Status: **Accepted** (2026-12-10). Context: the Explorer must let a user browse what a catalogue offers (`m03416`: "an explorer for stac or openeo data").

**Context**

There are two ways the page could learn a catalogue's collections:

1. **Through the worker**, adding a protocol message (`{type:"collections"}`) the shell sends and the worker answers, reusing the worker's `fetch`.
2. **Straight from the page**, as any other web client would, and keep the worker for item searches only.

Both catalogues were measured with an `Origin: http://localhost:5173` preflight-free GET on 2026-12-10:

| endpoint | status | CORS |
|---|---|---|
| `earth-search.aws.element84.com/v1/collections` | 200 | `access-control-allow-origin: *` |
| `openeo.dataspace.copernicus.eu/openeo/1.2/collections` | 200 | `access-control-allow-origin: *`, exposes `OpenEO-Costs`, `OpenEO-Identifier`, … |

Earth Search lists 9 collections; CDSE openEO lists 138 (ids like `SENTINEL2_L2A`, `SENTINEL_2_L1C` — note the two spellings live side by side).

**Decision**

The shell fetches listings. `src/catalogue.ts` owns the two URLs, the shared `{ collections: [...] }` parse, and the filter; `src/shell/CollectionBrowser.tsx` renders it inside the Explorer.

The worker stays the only path for **items**. A pick in the browser sets an id that the generated `ctx.stac.search` script passes as `collections: ["…"]` (or that `openEOScript(collection)` puts in `load_collection.id`). Nothing bypasses the script: what the console shows is what ran.

**Consequences**

- No protocol change, no version bump, no worker code touched — the listing is a read of a public catalogue, the same shape as reading a map tile.
- A listing can load while the worker is still booting, so the Explorer is useful before the first run. It also means a broken catalogue fails visibly in the panel (`data-testid="collections-status"` shows the HTTP status) instead of as a run error.
- Two fetch paths to the same catalogues now exist. They are kept honest by construction: the shell never normalises items, only ids and titles, and `tests/catalogue.test.ts` pins the parser to the `{collections:[{id,title,description}]}` shape both services serve.
- If either service ever drops `*` CORS, the fallback is the ADR-0011 proxy (`/api/fetch`) — the decision does not add a new requirement on the optional backend, because browsing degrades to "type the id yourself", which still works.
- Verified on the production origin, not just locally (2026-12-10): from `https://zhu181.github.io/cloud-wasm-gis/` the browser listed 9 Earth Search collections and all 138 CDSE ones with zero console errors, and `docs/acceptance.md` §5 logs it. A `*` CORS header measured with `curl` and a browser read from the deployed origin are different claims; both now hold.
- The Explorer's two choices are independent (`Search:` vs `openEO job:`), because a STAC id is not an openEO id; `tests/smoke.spec.ts` asserts picking one leaves the other alone.
