import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import type { LoopContract } from "../../src/contract/schema.js";
import { buildProcessInstanceId } from "../../src/runtime/processIdentity.js";
import type { RuntimeAdapter } from "../../src/runtime/types.js";

// Shared arrange-step builders for runLoop.integration.test.ts and leaseLifecycle.integration.test.ts
// (Orca #644 R9-7). Assertions stay in the tests; these only build what a test runs against.

// `base` with some executionPolicy fields replaced, everything else kept.
export function withExecutionPolicy(
  base: LoopContract,
  overrides: Partial<LoopContract["executionPolicy"]>,
): LoopContract {
  return {
    ...base,
    executionPolicy: {
      ...base.executionPolicy,
      ...overrides,
    },
  };
}

// `base` with some verification fields replaced, everything else kept.
export function withVerification(
  base: LoopContract,
  overrides: Partial<LoopContract["verification"]>,
): LoopContract {
  return {
    ...base,
    verification: {
      ...base.verification,
      ...overrides,
    },
  };
}

// The execute result of an attempt that edited src/index.ts and reported it.
export function editedSourceExecution() {
  return {
    changedFiles: ["src/index.ts"],
    diffPatch: "diff --git a/src/index.ts b/src/index.ts",
    commandOutputs: ["edited"],
    stdoutStderrLog: "ok",
  };
}

// An adapter whose criterion lives entirely in execute: plan names src/index.ts, and verify must never
// be reached (it throws, so a run that gets there fails loudly).
export function executeOnlyAdapter(phases: Pick<RuntimeAdapter, "execute">): RuntimeAdapter {
  return {
    async plan() {
      return { summary: "change src/index.ts", primaryTargetPaths: ["src/index.ts"] };
    },
    execute: phases.execute,
    async verify() {
      throw new Error("verify should not run");
    },
  };
}

// Overwrites the run's owner record with this process's own claim at epoch 1, marked lost: the
// state an attempt sees when ownership is lost under it.
export async function writeLostOwnerRecord(runDir: string): Promise<void> {
  await writeFile(join(runDir, "owner-record.json"), JSON.stringify({
    runId: "task-1",
    logicalSessionId: "task-1:lost",
    currentOwnerEpoch: 1,
    currentProcessInstanceId: buildProcessInstanceId(),
    lastAffirmedAt: "2026-07-23T00:00:00.000Z",
    ownerStatus: "lost",
    supersededByEpoch: null,
  }, null, 2));
}

// process.kill refuses `refusedPid` with EPERM (liveness undetermined) and answers true for any other
// pid. process.kill is global: the caller must mockRestore() the returned spy.
export function spyOnKillRefusingWithEperm(refusedPid: number) {
  return vi.spyOn(process, "kill").mockImplementation((pid: number) => {
    if (pid === refusedPid) {
      const errno = new Error("operation not permitted") as NodeJS.ErrnoException;
      errno.code = "EPERM";
      throw errno;
    }
    return true;
  });
}
