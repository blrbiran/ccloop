import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LoopContract } from "../../src/contract/schema.js";
import { atomicReplacePrivateFile, ensurePrivateDirectory } from "../../src/control/paths.js";
import { canonicalHash, canonicalJson, type LoopStartEnvelope } from "../../src/control/protocol.js";
import { writeAccepted } from "../../src/control/store.js";
import { STEADY_POLL_MS } from "../../src/control/steadyPoll.js";
import { SOURCE_GONE_EXIT_GRACE_MS } from "../../src/control/worker.js";
import { FAKE_CODEX, sealCodex } from "./agentsFixture.js";

// Orca #644 R9-1 (2026-12-09): 34 ccloop workers were found alive for up to six days, each polling a test root that had
// been removed. The handoff-request watcher read the missing source directory as "no request yet", so a worker whose run
// had not settled had no way out. A worker whose source directory goes away (or is replaced by another directory at the
// same path) must stop and exit: nothing it would still write could land in its run, and polling costs CPU forever.
// The worker is held in a phase that never answers (fake codex `hang-in-plan`), the strongest case: the exit cannot wait
// for the phase to return.
const WORKER = resolve("src/control/worker.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function git(args: string[], cwd: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn("/usr/bin/git", args, { cwd, stdio: "ignore" });
    child.once("error", fail);
    child.once("exit", (code) => code === 0 ? done() : fail(new Error(`git ${args.join(" ")} exited ${code}`)));
  });
}

async function hangingWorkerSource(): Promise<{ root: string; sourceDir: string; marker: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ccloop-src-gone-")));
  const repo = join(root, "target"), sourceDir = join(root, "source"), marker = join(root, "codex-marker");
  await mkdir(repo); await mkdir(sourceDir, { mode: 0o700 }); await mkdir(join(sourceDir, "input"), { mode: 0o700 });
  await git(["init", "-q"], repo); await git(["config", "user.name", "Test"], repo); await git(["config", "user.email", "test@example.invalid"], repo);
  await writeFile(join(repo, "answer.txt"), "0\n"); await git(["add", "."], repo); await git(["commit", "-qm", "base"], repo);
  const sealed = await sealCodex({ command: [process.execPath, FAKE_CODEX, "hang-in-plan", marker], model: "fixture", budgetMode: "soft", sandbox: "workspace-write", timeoutMs: 60_000, killGraceMs: 50 });
  const contract: LoopContract = { objective: { taskId: "task-1", goal: "Set answer.txt", successCondition: "done", nonGoals: [] },
    context: { repoPath: repo, targetPaths: ["answer.txt"], relevantDocs: [], buildTestCommands: ["true"], constraints: [] },
    executionPolicy: { autonomyLevel: "L2", maxAttempts: 1, perAttemptTimeoutMs: 60_000, totalRuntimeBudgetMs: 120_000, tokenBudget: 1_000, worktreeRequired: true, partialOutcomeRecoveryWindowMs: 100 },
    safetyPolicy: { allowlistPaths: ["answer.txt"], denylistPaths: [], maxFilesTouched: 2, humanGateConditions: [] },
    verification: { verifierType: "agent", requiredChecks: ["true"], rejectOn: ["failure"], evidenceRequired: [] },
    escalationAndExit: { escalationTargets: [], pauseOn: [], stopOn: [], terminalStates: ["succeeded", "blocked_waiting_human", "exhausted", "cancelled", "failed"] } };
  const grant = { tokens: 2_000, activeMs: 120_000, attempts: 2, sessions: 1 };
  const envelope: LoopStartEnvelope = { protocol: 3, claim: { groupId: "group-1", workItemId: "work-1", taskId: "task-1", runId: "run-1", generation: 1, graphVersion: 1, targetVersion: 1,
    commandId: "command-1", configHash: sealed.configHash, agent: sealed.selection, grant: { work: grant, handoff: grant }, ownerToken: "owner-1" },
    contractHash: canonicalHash(contract), inputCheckpoint: null, work: { kind: "loop", contract, targetRepo: repo, base: "HEAD", sourceDir } };
  const controlDir = join(sourceDir, "control");
  await ensurePrivateDirectory(sourceDir, controlDir);
  await atomicReplacePrivateFile(sourceDir, join(controlDir, "config.json"), Buffer.from(canonicalJson(sealed.config)));
  await atomicReplacePrivateFile(sourceDir, join(controlDir, "envelope.json"), Buffer.from(canonicalJson(envelope)));
  await writeAccepted(sourceDir, { protocol: 1, envelopeHash: canonicalHash(envelope), executionId: "execution-1", configHash: sealed.configHash,
    generation: 1, acceptedAt: new Date().toISOString(), launch: "intended", worker: null });
  return { root, sourceDir, marker };
}

/** Starts the worker, waits until its plan call hangs, applies `remove` to the source directory, and times the exit. */
async function exitAfter(remove: (sourceDir: string) => Promise<void>): Promise<{ exitedWithinMs: number | null; code: number | null; agentAlive: boolean; sourceAfter: string[] | null }> {
  const { root, sourceDir, marker } = await hangingWorkerSource();
  const child = spawn(process.execPath, ["--import", "tsx", WORKER, "--source-dir", sourceDir, "--execution-id", "execution-1", "--nonce", "nonce-1"],
    { stdio: "ignore", env: { ...process.env, NODE_ENV: "production" } });
  const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  let agentPid: number | undefined;
  try {
    for (let i = 0; i < 600 && !existsSync(`${marker}.hanging`); i++) await sleep(50);
    expect(existsSync(`${marker}.hanging`), "the plan call never started").toBe(true);
    const registered = JSON.parse(await readFile(join(sourceDir, "control", "processes.json"), "utf8")) as Array<{ pid: number }>;
    agentPid = registered.at(-1)!.pid;
    // The worker is mid-phase: alive, polling, its agent call hanging.
    expect(alive(child.pid!)).toBe(true);
    const removedAt = Date.now();
    await remove(sourceDir);
    // Bound: one poll to notice, the grace for the run to unwind, and slack for a loaded machine.
    const bound = STEADY_POLL_MS + SOURCE_GONE_EXIT_GRACE_MS + 2_000;
    const code = await Promise.race([exited, sleep(bound).then(() => "timeout" as const)]);
    const exitedWithinMs = code === "timeout" ? null : Date.now() - removedAt;
    // The abort reaches the agent's process group, so the hanging call does not outlive its worker.
    let agentAlive = alive(agentPid);
    for (let i = 0; i < 40 && agentAlive; i++) { await sleep(50); agentAlive = alive(agentPid); }
    // What stands at the source path once the worker is gone: a removed directory stays removed, a foreign one unwritten.
    const sourceAfter = existsSync(sourceDir) ? (await readdir(sourceDir, { recursive: true })).sort() : null;
    return { exitedWithinMs, code: code === "timeout" ? null : code, agentAlive, sourceAfter };
  } finally {
    try { child.kill("SIGKILL"); } catch { /* exited */ }
    if (agentPid !== undefined) { try { process.kill(-agentPid, "SIGKILL"); } catch { /* gone */ } try { process.kill(agentPid, "SIGKILL"); } catch { /* gone */ } }
    await rm(root, { recursive: true, force: true });
  }
}

describe("a worker whose source directory goes away exits (Orca #644 R9-1, leaked workers)", { timeout: 60_000 }, () => {
  it("exits with 1, promptly, when its source directory is removed mid-phase, and writes nothing back", async () => {
    // mutation: drop the source-directory check from the watcher -> the worker is still alive at the bound, red
    const outcome = await exitAfter((dir) => rm(dir, { recursive: true, force: true }));
    expect(outcome.exitedWithinMs, "worker still alive at the bound").not.toBeNull();
    expect(outcome).toEqual({ exitedWithinMs: outcome.exitedWithinMs, code: 1, agentAlive: false, sourceAfter: null });
  });

  it("exits when another directory now stands at its source path, and leaves that directory untouched", async () => {
    const outcome = await exitAfter(async (dir) => {
      await rename(dir, `${dir}.moved`);
      await mkdir(dir); await writeFile(join(dir, "replacement"), "not this run's\n");
    });
    expect(outcome.exitedWithinMs, "worker still alive at the bound").not.toBeNull();
    expect(outcome).toEqual({ exitedWithinMs: outcome.exitedWithinMs, code: 1, agentAlive: false, sourceAfter: ["replacement"] });
  });
});
