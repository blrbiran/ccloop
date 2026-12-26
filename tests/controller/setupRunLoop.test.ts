import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { LoopContract } from "../../src/contract/schema.js";
import { prepareContinuationContract } from "../../src/control/materialize.js";
import { runLoop, type RunControlHooks } from "../../src/controller/runLoop.js";
import { ScriptedAgent } from "../scriptedAgent.js";
import type { AttemptContext, AttemptPlan, ExecutePhaseResult, RuntimeAdapter, VerificationResult } from "../../src/runtime/types.js";
import { buildBundle } from "../control/optionalMaterializeFixture.js";
import { createContract, createRepo } from "./optionalFixture.js";

// Task setup commands (spec 2026-11-04 §4.4): setup runs in every attempt after the worktree exists (and after a
// continuation's predecessor tree is restored into it) and before the agent's first phase. Orca spec
// 2026-12-24-checks-decide §3: it only prepares, so a command that fails is told to the agent and the checks decide; the
// run ends `setup-failed` only when the worktree cannot be put back to what it was.
const execFileAsync = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

/** A scripted adapter that counts its calls and records, when plan starts, whether a path exists in the worktree. */
class Recording extends ScriptedAgent {
  calls = 0;
  sawAtPlan: boolean | null = null;
  setups: Array<AttemptContext["setup"]> = [];
  constructor(private readonly probe: string | null = null) {
    super([{
      plan: { summary: "change src/index.ts", primaryTargetPaths: ["src/index.ts"] },
      execution: { changedFiles: ["src/index.ts"], diffPatch: "", commandOutputs: [], stdoutStderrLog: "" },
      verification: { approved: true, rejectCategory: "", primaryTargetPaths: ["src/index.ts"], failingCommand: null, safeToRetry: false, evidence: [], pauseSignals: [], stopSignals: [] },
    }]);
  }
  override async plan(context: AttemptContext): Promise<AttemptPlan> {
    this.calls += 1;
    this.setups.push(context.setup);
    if (this.probe !== null) this.sawAtPlan = existsSync(join(context.worktreePath, this.probe));
    return super.plan(context);
  }
  override async execute(context: AttemptContext): Promise<ExecutePhaseResult> { this.calls += 1; this.setups.push(context.setup); return super.execute(context); }
  override async verify(context: AttemptContext): Promise<VerificationResult> { this.calls += 1; return super.verify(context); }
}

async function repoWithIgnores(): Promise<string> {
  const repo = await createRepo();
  dirs.push(repo);
  await writeFile(join(repo, ".gitignore"), "node_modules_marker\nnode_modules/\n");
  await execFileAsync("git", ["add", ".gitignore"], { cwd: repo });
  await execFileAsync("git", ["commit", "-qm", "ignores"], { cwd: repo });
  return repo;
}

async function runWith(setupCommands: string[] | undefined, adapter: RuntimeAdapter, hooks?: RunControlHooks, perAttemptTimeoutMs?: number, checks = ["true"]) {
  const repo = await repoWithIgnores();
  const runDir = await mkdtemp(join(tmpdir(), "ccloop-setup-run-"));
  dirs.push(runDir);
  const contract = createContract(repo, checks);
  if (setupCommands !== undefined) contract.context.setupCommands = setupCommands;
  if (perAttemptTimeoutMs !== undefined) contract.executionPolicy.perAttemptTimeoutMs = perAttemptTimeoutMs;
  // The scripted adapter holds one attempt; a red check ends the run on it.
  if (checks[0] !== "true") contract.executionPolicy.maxAttempts = 1;
  const state = await runLoop(contract, runDir, adapter, hooks);
  const persisted = JSON.parse(await readFile(join(runDir, "loop-state.json"), "utf8"));
  return { state, persisted, runDir };
}

const run = (setupCommands: string[] | undefined, adapter: RuntimeAdapter) => runWith(setupCommands, adapter);

async function events(runDir: string): Promise<Array<{ type: string; detail: string }>> {
  return (await readFile(join(runDir, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

describe("setup commands in runLoop", () => {
  it("setup runs before the plan phase", async () => {
    const adapter = new Recording("node_modules_marker");
    const { state } = await run(["echo s > node_modules_marker"], adapter);
    expect(adapter.sawAtPlan).toBe(true);
    expect(state.status).toBe("succeeded");
  });

  it("an attempt goes on after a failed setup, which plan and execute are told of, and green checks end it succeeded", async () => {
    const adapter = new Recording();
    const { state, runDir } = await run(["echo no network >&2; exit 2", "echo x > stray.txt"], adapter);
    expect(state.status).toBe("succeeded");
    expect(adapter.calls).toBeGreaterThanOrEqual(2);
    const report = { failed: [{ command: "echo no network >&2; exit 2", how: "exit=2", tail: "no network" }], putBack: ["stray.txt"] };
    expect(adapter.setups).toEqual([report, report]);
    expect(existsSync(join(runDir, "attempts", "1", "setup-2.log"))).toBe(true);
  });

  it("a clean setup tells the agent nothing", async () => {
    const adapter = new Recording();
    await run(["true"], adapter);
    expect(adapter.setups).toEqual([undefined, undefined]);
  });

  // Orca's ladder reads the entry: the person sees which command left the check without what it needs.
  it("a check that is red after a failed setup keeps its cause and names the setup command in its evidence", async () => {
    const { persisted, runDir } = await runWith(["exit 2", "true"], new Recording(), undefined, undefined, ["exit 7"]);
    expect(persisted.status).not.toBe("succeeded");
    expect(persisted.failureCause).toMatchObject({ cause: "required-check-failed", phase: "verify" });
    const stored = JSON.parse(await readFile(join(runDir, "attempts", "1", "verify.json"), "utf8"));
    expect(stored.evidence).toEqual(["command output | required check failed: exit 7 | exit=7", "setup command failed: exit 2 exit=2"]);
  });

  it("a red check after a setup that only had its changes put back names no setup", async () => {
    const { runDir } = await runWith(["echo x > stray.txt"], new Recording(), undefined, undefined, ["exit 7"]);
    const stored = JSON.parse(await readFile(join(runDir, "attempts", "1", "verify.json"), "utf8"));
    expect(stored.evidence).toEqual(["command output | required check failed: exit 7 | exit=7"]);
  });

  it("a setup that moved HEAD ends the run setup-failed with no agent call, and the worktree is removed", async () => {
    const adapter = new Recording();
    const { persisted, runDir } = await run(["git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m s"], adapter);
    expect(persisted.status).toBe("failed");
    expect(persisted.failureCause).toEqual({ cause: "setup-failed", phase: "setup", retries: 0, detail: "setup-restore-failed: HEAD moved" });
    expect([adapter.calls, persisted.attemptsUsed]).toEqual([0, 1]);
    expect(existsSync(join(runDir, "worktrees", "attempt-1"))).toBe(false);
  });

  it("absent setupCommands runs no setup", async () => {
    const { state, runDir } = await run(undefined, new Recording());
    expect(state.status).toBe("succeeded");
    expect(existsSync(join(runDir, "attempts", "1", "setup-1.log"))).toBe(false);
  });

  // Fix round 1 ruling: setup's measured time comes off the remaining time before the first phase.
  it("setup's elapsed time is deducted before the plan phase", async () => {
    let remainingAtPlan: number | null = null;
    const adapter = new Recording();
    const plan = adapter.plan.bind(adapter);
    adapter.plan = async (context) => { remainingAtPlan = context.state.budgetSnapshot.timeRemainingMs; return plan(context); };
    await run(["sleep 0.5"], adapter);
    expect(remainingAtPlan).not.toBeNull();
    expect(remainingAtPlan!).toBeLessThanOrEqual(60_000 - 500);
  });

  // Fix round 1 (Review Focus 3): a handoff during setup ends the way a phase interrupted by a handoff does -- a boundary
  // event, the run left resumable for the handoff, no agent call -- not as a failed run.
  it("a handoff deadline during setup ends at the handoff boundary, not failed", async () => {
    const adapter = new Recording();
    const phaseAbort = new AbortController();
    setTimeout(() => phaseAbort.abort(), 300);
    const { state, persisted, runDir } = await runWith(["sleep 5"], adapter, { phaseSignal: phaseAbort.signal });
    expect(adapter.calls).toBe(0);
    expect(persisted.status).toBe("planning");
    expect(state.failureCause).toBeUndefined();
    expect((await events(runDir)).at(-1)).toMatchObject({ type: "handoff_interrupted", detail: "handoff deadline interrupted setup in attempt 1" });
  });

  it("a handoff latched at a setup registration ends at the handoff boundary", async () => {
    const adapter = new Recording();
    const stopRequested = { requested: false };
    const { persisted, runDir } = await runWith(["true"], adapter, {
      stopRequested,
      onProcessRegistered: async () => { stopRequested.requested = true; throw new Error("control-handoff-latched-before-prompt"); },
    });
    expect(adapter.calls).toBe(0);
    expect(persisted.status).toBe("planning");
    expect((await events(runDir)).at(-1)).toMatchObject({ type: "handoff_boundary", detail: "handoff requested during setup in attempt 1" });
  });

  // Spec 2026-12-26-one-command-runner-design.md §2. The check leaves a process outside its group that holds its output, so its
  // record is complete only after the drain. Mutation: drop `await checkInFlight` -> the run has ended with no outcome.json, red.
  it("a verify phase that runs out of time ends only once its check has", async () => {
    const escaped = join(await mkdtemp(join(tmpdir(), "ccloop-escaped-")), "pid");
    dirs.push(join(escaped, ".."));
    try {
      const { persisted, runDir } = await runWith(undefined, new Recording(), undefined, 1_500,
        [`perl -e 'use POSIX; setsid(); open(F, ">", "${escaped}"); print F $$; close F; sleep 30' & sleep 30`]);
      expect(persisted.status).toBe("exhausted");
      expect(JSON.parse(await readFile(join(runDir, "attempts", "1", "checks", "1", "outcome.json"), "utf8"))).toMatchObject({ aborted: true });
    } finally {
      const pid = Number(await readFile(escaped, "utf8").catch(() => "0"));
      if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("a refused setup registration with no handoff ends the run failed as for a phase", async () => {
    const adapter = new Recording();
    const { persisted, runDir } = await runWith(["true"], adapter, {
      onProcessRegistered: async () => { throw new Error("control-handoff-latched-before-prompt"); },
    });
    expect(adapter.calls).toBe(0);
    expect(persisted.status).toBe("failed");
    expect(persisted.failureCause).toEqual({ cause: "unknown", phase: null, retries: 0, detail: null });
    expect(existsSync(join(runDir, "worktrees", "attempt-1"))).toBe(false);
  });

  it("each setup command's process group is registered", async () => {
    const registered: Array<{ phase: string; pid: number; pgid: number }> = [];
    const { state } = await runWith(["true"], new Recording(), { onProcessRegistered: async (registration) => { registered.push(registration); } });
    expect(state.status).toBe("succeeded");
    expect(registered.filter((entry) => entry.phase === "setup")).toHaveLength(1);
  });

  // Final-review M1: a handoff requested while setup ran stops at the boundary after setup -- the agent's first phase
  // would otherwise start (and cost) after the operator asked the run to hand off.
  it("a handoff requested during a setup that passes ends at the boundary after setup", async () => {
    const adapter = new Recording();
    const stopRequested = { requested: false };
    const { persisted, runDir } = await runWith(["true"], adapter, {
      stopRequested,
      onProcessRegistered: async () => { stopRequested.requested = true; },
    });
    expect(adapter.calls).toBe(0);
    expect(persisted.status).toBe("planning");
    expect((await events(runDir)).at(-1)).toMatchObject({ type: "handoff_boundary", detail: "handoff requested after setup in attempt 1" });
  });

  // Final-review M2 ruling: a setup stopped by the attempt's time (not its own 15-minute cap) is the attempt out of
  // time -- the operator sees the budget-exhausted reason, as for a phase that ran out of time.
  it("a setup that runs out of the attempt's time ends exhausted, not setup-failed", async () => {
    const adapter = new Recording();
    const { persisted, runDir } = await runWith(["sleep 5"], adapter, undefined, 400);
    expect(adapter.calls).toBe(0);
    expect(persisted.status).toBe("exhausted");
    expect(persisted.stopReason).toBe("runtime or token budget exhausted");
    expect(persisted.failureCause).toEqual({ cause: "budget-exhausted", phase: null, retries: 0, detail: null });
    expect(existsSync(join(runDir, "worktrees", "attempt-1"))).toBe(false);
  });

  // Final-review M6: a command may be 4096 characters; what Orca stores and shows of it is bounded like a cause detail.
  it("a failing 4096-character setup command's evidence entry is bounded", async () => {
    const { runDir } = await runWith([`exit 3 #${"x".repeat(4096 - 8)}`], new Recording(), undefined, undefined, ["false"]);
    const stored = JSON.parse(await readFile(join(runDir, "attempts", "1", "verify.json"), "utf8"));
    expect(stored.evidence.at(-1)).toMatch(/^setup command failed: exit 3 #x+ exit=3$/);
    expect(Buffer.byteLength(stored.evidence.at(-1))).toBeLessThanOrEqual(560);
  });

  describe("a continuation", () => {
    async function continuation(setupCommands: string[]) {
      const h = await buildBundle();
      dirs.push(h.root);
      const contract: LoopContract = {
        objective: { taskId: "resume", goal: "continue", successCondition: "done", nonGoals: [] },
        context: { repoPath: h.targetRepo, targetPaths: ["tracked.txt"], relevantDocs: [], buildTestCommands: ["true"], constraints: [], setupCommands },
        executionPolicy: { autonomyLevel: "L2", maxAttempts: 1, perAttemptTimeoutMs: 10_000, totalRuntimeBudgetMs: 20_000, tokenBudget: 100, worktreeRequired: true, partialOutcomeRecoveryWindowMs: 0 },
        safetyPolicy: { allowlistPaths: [], denylistPaths: [], maxFilesTouched: 20, humanGateConditions: [] },
        verification: { verifierType: "agent", requiredChecks: ["true"], rejectOn: ["failure"], evidenceRequired: [] },
        escalationAndExit: { escalationTargets: [], pauseOn: [], stopOn: [], terminalStates: ["succeeded", "blocked_waiting_human", "exhausted", "cancelled", "failed"] },
      };
      const prepared = await prepareContinuationContract(contract, h.runDir, h.input);
      let planCalls = 0;
      const adapter: RuntimeAdapter = {
        plan: async () => { planCalls += 1; throw new Error("stop after plan started"); },
        execute: async () => { throw new Error("execute should not run"); },
        verify: async () => { throw new Error("verify should not run"); },
      };
      await runLoop(prepared, h.runDir, () => adapter, { firstWorkspaceInput: h.input });
      const persisted = JSON.parse(await readFile(join(h.runDir, "loop-state.json"), "utf8"));
      return { planCalls, persisted };
    }

    // The restored tree is dirty against HEAD (staged and unstaged edits, untracked files): setup is judged by what it
    // changed, not by whether the tree is clean.
    it("a continuation's restored tree passes when setup writes only ignored files", async () => {
      const { planCalls, persisted } = await continuation(["echo more >> ignored.txt"]);
      expect(planCalls).toBe(1);
      expect(persisted.failureCause?.cause).not.toBe("setup-failed");
    });

    it("a continuation's setup that changes a restored tracked file is put back, and the attempt goes on", async () => {
      const { planCalls, persisted } = await continuation(["echo more >> tracked.txt"]);
      expect(planCalls).toBe(1);
      expect(persisted.failureCause?.cause).not.toBe("setup-failed");
    });
  });
});
