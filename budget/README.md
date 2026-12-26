# Budget baseline

`baseline.json` is the last CI measurement of §2's click→first-frame interval
(`scripts/measure-budget.mjs`), committed so the `budget` job in
`.github/workflows/ci.yml` can fail a PR that regresses it by more than 20 %
(#70, #71's test bar, #84's pre-deploy gate).

**It is not committed yet, deliberately.** The measurement is network-bound
(`effectiveMbps` in the file records the achieved rate), and two local runs on
the reference machine a minute apart measured 3.4 s and 4.9 s — a 45 % spread
from egress alone. A baseline seeded from a laptop would be a coin flip, so the
first measurement must come from the runner:

1. Push, let `ci` run on `main` (or `workflow_dispatch` it).
2. Download the `budget-measurement` artifact.
3. Commit it verbatim as `budget/baseline.json` (keep `measuredAt`: the age is
   part of the record).

Until that file exists the job prints "none at budget/baseline.json — commit
this run as the baseline" and passes, so PRs are never blocked by a gate that
has no number to compare against.

Rules once it exists:

- **Only CI writes the number.** A laptop's egress rate is not comparable with
  a runner's, so a local run is for attribution, not for the baseline.
- **A green budget job means "not more than 20 % slower than the committed
  baseline"**, not "under 2 s". The 2 s verdict is `withinBudget` in the
  artifact, kept beside the number so the gap stays visible.
- **Refreshing on a faster runner is a decision, not a chore**: it silently
  moves the bar for every later PR, so say so in the commit message.
