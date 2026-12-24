import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Orca session 83785f19 (2026-12-25): vitest's 5 s default measured the machine -- no gate here had been green under
    // load, and phasesCompleted, taskResultOutcome and updates kept going red on it. Same base and same stretch as Orca's.
    testTimeout: 20_000,
    setupFiles: ["tests/setup/scopeTmpdir.ts", "tests/setup/relocateCatalogCache.ts", "tests/setup/loadScaledTimeout.ts"],
  },
});
