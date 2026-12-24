/**
 * A test's wall-clock budget measures the machine as well as the product (Orca tests/helpers/loadScale.ts, 2026-12-03).
 * One factor -- the 1-minute load over the cpu count, never below 1, capped at LOAD_SCALE_CAP -- stretches it: an idle
 * machine keeps the written budget, and a real hang still fails within LOAD_SCALE_CAP times it.
 */
import os from "node:os";

export const LOAD_SCALE_CAP = 4;
/** vitest.config.ts's testTimeout: what a test gets on an idle machine. */
export const DEFAULT_TEST_TIMEOUT_MS = 20_000;

export function loadFactor(load: number, cpus: number): number {
  return Math.min(LOAD_SCALE_CAP, Math.max(1, cpus > 0 ? load / cpus : 1));
}

/** `baseMs` stretched by the load read now. */
export const loadScaledMs = (baseMs: number): number => Math.round(baseMs * loadFactor(os.loadavg()[0] ?? 0, os.availableParallelism()));
