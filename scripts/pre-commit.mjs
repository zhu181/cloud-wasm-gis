// Pre-commit gate: `npm run check` must pass before a commit lands.
// Runs `vp check` without --fix so drift is reported, not silently written.
// Skip with `git commit --no-verify`.
import { spawnSync } from "node:child_process";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const result = spawnSync(npm, ["run", "check"], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (result.status !== 0) {
  console.error(
    "\npre-commit: `npm run check` failed — fix and re-stage, or use `git commit --no-verify`.",
  );
  process.exit(result.status ?? 1);
}
