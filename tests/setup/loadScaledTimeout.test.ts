import { expect, it } from "vitest";
import { DEFAULT_TEST_TIMEOUT_MS, LOAD_SCALE_CAP, loadFactor } from "../helpers/loadScale.js";
import config from "../../vitest.config.js";

it("a test without a budget of its own gets the default, stretched, never vitest's 5 s", ({ task }) => {
  // mutation: drop testTimeout from vitest.config.ts -> undefined, red; drop the setup's vi.setConfig under load -> red there.
  expect((config as { test: { testTimeout?: number } }).test.testTimeout).toBe(DEFAULT_TEST_TIMEOUT_MS);
  // mutation: drop loadScaledTimeout.ts from setupFiles -> not listed, red on an idle machine too.
  expect((config as { test: { setupFiles: string[] } }).test.setupFiles).toContain("tests/setup/loadScaledTimeout.ts");
  const timeout = (globalThis as { __vitest_worker__?: { config: { testTimeout: number } } }).__vitest_worker__!.config.testTimeout;
  expect(timeout).toBeGreaterThanOrEqual(DEFAULT_TEST_TIMEOUT_MS);
  expect(timeout).toBeLessThanOrEqual(DEFAULT_TEST_TIMEOUT_MS * LOAD_SCALE_CAP);
  expect(task.name).toContain("5 s");
});

it("stretches by load over cpus, never shortens, and stays bounded", () => {
  expect(loadFactor(2, 10)).toBe(1);
  expect(loadFactor(30, 10)).toBe(3);
  expect(loadFactor(230, 10)).toBe(LOAD_SCALE_CAP);
  expect(loadFactor(5, 0)).toBe(1);
});
