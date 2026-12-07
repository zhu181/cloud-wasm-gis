# A STAC Item is the universal result, local and cloud alike

Local `ctx.run` output and openEO job output are both normalised to STAC-like Items and pushed through the same `ctx.map.addLayer` render pipeline. This keeps the script surface to a function-name swap and lets local and cloud results share one layer panel, at the cost of wrapping openEO's job state machine (`createJob` -> `startJob` -> `monitorJob` -> `getResultsAsStac`) behind `ctx.openeo`.

**Considered options**

- **Separate local and cloud result types**: less wrapping, but two render paths and two layer models, and the side-by-side comparison the demo depends on would not be free.
