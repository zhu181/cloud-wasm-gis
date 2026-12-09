# The 2 s budget: measured, not gated, until a reference network exists

Status: **Accepted.** Amends `docs/acceptance.md` §2 (the criterion itself is unchanged; its status as a gate is not).

Acceptance §2 gates the prototype on "small data produces a result within 2 seconds of pressing run", measured on a reference machine with **≥ 50 Mbps down and RTT ≤ 50 ms** to the S3 bucket that serves the COG bands. On 2026-12-09 the chain was measured five times from the only machine available, through every route that machine has:

| route | run → layer | band fetch (1.01 MiB) | page's own share |
|---|---|---|---|
| direct | 6001 / 13130 / 20846 ms | 20.1 s | 715–863 ms |
| egress proxy `:40000` | 3925 / 3949 / 4426 / 4956 ms | 3.0–3.8 s | 573–1380 ms |
| egress proxy `:7890` | 7500 ms | 6.4 s | 1068 ms |

Raw `curl` to the same object: 83 KB/s direct, 1.34 MB/s through `:40000`. The precondition is not "marginally unmet" — the best available route is **18× short** of it, and the maintainer states no better route will ever be available (`"i cannot give any better route ever"`, 2026-12-09). The spike's own cost table (`research/cog-bytes-to-layer.md`) already showed TTFB-dominated variance from 5 s to 98 s depending on egress, so the number says more about the link than about the page.

**Decision**

The 2 s budget remains in acceptance §2 as the design's criterion, **and is not treated as a gate that anyone can currently pass**. What gets tracked instead:

- **The page's own share** — click → first frame minus S3 fetch wall clock, as reported by `scripts/measure-budget.mjs`. It is the part the code controls; it measures **573–1380 ms** across five runs, which is inside the budget.
- **The transfer time, recorded with its route**, so a proxied number is never mistaken for a bare-metal one and a future run on a real reference network can be compared against something.

Nothing in CI asserts wall-clock network time (unchanged, and for the reason §2 gives: a GitHub runner's egress is uncontrolled).

**Consequences**

- The budget's headline claim — "2 seconds on a reference machine" — stays **unverified**, and `docs/acceptance.md` §5 says so in the same words. It is deferred, not waived: the gate re-opens when a machine with a 50 Mbps path to `us-west-2` measures it, and the measurement command is written down for that day.
- Anyone reading an evidence row must read its route column. The numbers above are the only ones the project has, and none of them is a budget number.
- The alternative — asserting the budget on a throttled link — would be a gate that is red forever and would teach the team to ignore it, which is worse than a gate that is honestly open.
