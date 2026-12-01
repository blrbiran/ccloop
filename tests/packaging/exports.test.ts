import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * ccloop is a library for one thing besides its bin: the test-outcome reader and judgment Orca shares (Orca spec
 * 2026-12-02-test-outcomes-across-runners-and-flaky-design.md §8.C), imported as `ccloop/test-outcomes`. An `exports` map
 * closes every other subpath, so it must keep `./package.json` open: Orca finds the installed bin by resolving
 * `ccloop/package.json` (Orca src/control/ccloopBin.ts). Resolution here is Node's own, from a consumer whose
 * node_modules/ccloop is this checkout.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  files?: string[];
  exports?: Record<string, string | { types?: string; default?: string }>;
};
const ships = (path: string) => (manifest.files ?? []).some((entry) => {
  const name = entry.replace(/\/$/, "");
  return path === name || path.startsWith(`${name}/`);
});
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("ccloop's package exports", () => {
  it("still lets a consumer resolve ccloop/package.json", () => {
    const consumer = mkdtempSync(join(tmpdir(), "ccloop-consumer-"));
    dirs.push(consumer);
    mkdirSync(join(consumer, "node_modules"));
    symlinkSync(root, join(consumer, "node_modules", "ccloop"));
    const resolved = createRequire(join(consumer, "index.js")).resolve("ccloop/package.json");
    expect(realpathSync(resolved)).toBe(realpathSync(join(root, "package.json")));
  });

  it("maps ccloop/test-outcomes to the shipped build of src/testOutcomes/testOutcomes.ts, with its types", () => {
    expect(manifest.exports?.["./test-outcomes"]).toEqual({
      types: "./dist/src/testOutcomes/testOutcomes.d.ts",
      default: "./dist/src/testOutcomes/testOutcomes.js",
    });
    for (const target of ["dist/src/testOutcomes/testOutcomes.d.ts", "dist/src/testOutcomes/testOutcomes.js"]) expect(ships(target), target).toBe(true);
    // tsc's rootDir is the package root, so src/X.ts builds to dist/src/X.js.
    expect(readFileSync(join(root, "src", "testOutcomes", "testOutcomes.ts"), "utf8")).toContain("export function judgeObservations");
  });

  it("opens no other subpath", () => {
    expect(Object.keys(manifest.exports ?? {}).sort()).toEqual(["./package.json", "./test-outcomes"]);
  });
});
