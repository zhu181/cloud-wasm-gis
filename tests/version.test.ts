import { expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ADR-0020 (#84): the app's version is semver, and it is one value. The About
// line reads `__APP_VERSION__`, which vite.config.ts injects from package.json;
// the release notes (CHANGELOG.md) open on the same number. A mismatch means a
// release was cut in one place and not the other.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("package.json is semver and CHANGELOG.md's newest heading names it", () => {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
  };
  expect(version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);

  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const firstHeading = /^## (\S+)/m.exec(changelog)?.[1];
  expect(firstHeading, "CHANGELOG.md has no `## <version>` heading").toBe(version);
});

test("vite injects __APP_VERSION__ into the page, and the header shows it", () => {
  const config = readFileSync(join(root, "vite.config.ts"), "utf8");
  expect(config).toContain("__APP_VERSION__");
  expect(config).toContain('readFileSync(resolve("package.json")');
});
