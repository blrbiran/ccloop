import { vi } from "vitest";
import { DEFAULT_TEST_TIMEOUT_MS, loadScaledMs } from "../helpers/loadScale.js";

// vitest reads the default when it collects a test, after the setup files ran, so each file gets the budget of the load it
// starts under. A test's own budget is written loadScaledMs(N) where it needs to stretch too.
vi.setConfig({ testTimeout: loadScaledMs(DEFAULT_TEST_TIMEOUT_MS) });
