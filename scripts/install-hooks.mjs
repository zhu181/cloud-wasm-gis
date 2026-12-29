// Point git at the repo's checked-in hooks (.githooks/). Dependency-free: no
// husky/lefthook. Per clone, run once: `npm run hooks:install`.
import { spawnSync } from "node:child_process";

const result = spawnSync("git", ["config", "core.hooksPath", ".githooks"], { stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 1);
console.log("git hooks enabled: core.hooksPath=.githooks (pre-commit runs `npm run check`)");
