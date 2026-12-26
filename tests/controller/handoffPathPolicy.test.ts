// Task handoffs (Orca spec 2026-11-12 tester follow-up G §10.2): the agent writes handoff.md and summary.md into Orca's
// output directory, outside the worktree. They are not changes of the attempt: paths come from git, whatever the answer
// lists (rewritten 2026-12-26 with the person's approval, Orca tester issue 821; before, entries were filtered by path).
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runLoop } from "../../src/controller/runLoop.js";
import type { RuntimeAdapter } from "../../src/runtime/types.js";
import { fixture } from "../control/optionalFixture.js";
import { createContract, createRepo } from "./optionalFixture.js";

const cleanups: string[] = [];
afterEach(async () => { for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe("a run whose executor lists the handoff files in changedFiles", () => {
  for (const withHandoff of [true, false]) {
    it(withHandoff ? "is not blocked as an allowlist miss" : "without work.handoff the same answer is judged by git too", async () => {
      const repo = await realpath(await createRepo()); cleanups.push(repo);
      const outputDir = await realpath(await mkdtemp(join(tmpdir(), "handoff-out-"))); cleanups.push(outputDir);
      const runDir = `${repo}-run`; cleanups.push(runDir);
      const { root, envelope } = await fixture(); cleanups.push(root);
      const base = createContract(repo, ["true"], null);
      const contract = { ...base, verification: { ...base.verification, verifierType: "agent" as const } };
      const seen: Record<string, unknown> = {};
      const input = { ...envelope, work: { ...envelope.work, contract, targetRepo: repo, ...(withHandoff ? { handoff: { inputDir: root, outputDir } } : {}) } };
      const adapter: RuntimeAdapter = {
        plan: async (context) => { seen.plan = context.handoff; return { summary: "edit", primaryTargetPaths: ["src/index.ts"] }; },
        execute: async (context) => {
          seen.execute = context.handoff;
          await writeFile(join(context.worktreePath, "src", "index.ts"), "export const value = 2;\n");
          await mkdir(outputDir, { recursive: true });
          await writeFile(join(outputDir, "handoff.md"), "H");
          return { changedFiles: ["src/index.ts", join(outputDir, "handoff.md"), relative(context.worktreePath, join(outputDir, "summary.md"))], diffPatch: "", commandOutputs: [], stdoutStderrLog: "" };
        },
        verify: async (context) => {
          seen.verify = context.handoff;
          return { approved: true, rejectCategory: "", primaryTargetPaths: ["src/index.ts"], failingCommand: null, safeToRetry: false, evidence: ["ok"], pauseSignals: [], stopSignals: [] };
        },
      };
      const state = await runLoop(contract, runDir, adapter, { taskResultInput: input as never });
      // The directories reach plan and execute (each a separate call that shares no context), never verify.
      expect(seen).toEqual(withHandoff ? { plan: { inputDir: root, outputDir }, execute: { inputDir: root, outputDir }, verify: undefined } : { plan: undefined, execute: undefined });
      expect(state.status).toBe("succeeded");
      expect(JSON.parse(await readFile(join(runDir, "attempts", "1", "execution.json"), "utf8")).changedFiles).toEqual(["src/index.ts"]);
    }, 30_000);
  }
});
