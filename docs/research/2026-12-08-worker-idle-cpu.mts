// Orca #644: what a live control worker costs in CPU while its agent is busy and nothing else happens. The worker is a
// real process (src/control/worker.ts under tsx); the agent is the fake claude CLI sleeping in its plan phase, so every
// CPU-second the worker spends in the window is its own polling. Reads `ps -o time=` of the worker at both ends.
// Run: node --import tsx docs/research/2026-12-08-worker-idle-cpu.mts   (WINDOW_MS, default 20000)
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { LoopContract } from "../../src/contract/schema.js";
import { resolveAgent } from "../../src/agents/materialize.js";
import { requestHandoff } from "../../src/control/handoff.js";
import { atomicReplacePrivateFile, ensurePrivateDirectory } from "../../src/control/paths.js";
import { canonicalHash, canonicalJson } from "../../src/control/protocol.js";
import { writeAccepted } from "../../src/control/store.js";
import { claudeInstallation, FAKE_CLAUDE_CLI, startEnvelope, writeAgentsTable } from "../../tests/control/agentsFixture.js";

const exec = promisify(execFile);
const windowMs = Number(process.env.WINDOW_MS ?? 20_000);
const cpuSeconds = async (pid: number): Promise<number> => {
  const text = (await exec("ps", ["-o", "time=", "-p", String(pid)])).stdout.trim();
  const parts = text.split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
};

const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-idle-cpu-")));
try {
  const repo = join(dir, "target"), sourceDir = join(dir, "source"), marker = join(dir, "claude-marker"), script = join(dir, "script.json");
  await mkdir(repo); await mkdir(join(sourceDir, "input"), { recursive: true });
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "T"], ["config", "user.email", "t@example.invalid"]]) await exec("git", args, { cwd: repo });
  await writeFile(join(repo, "answer.txt"), "0\n"); await exec("git", ["add", "."], { cwd: repo }); await exec("git", ["commit", "-qm", "base"], { cwd: repo });
  await writeFile(script, JSON.stringify({ "task-1": { files: { "answer.txt": "42\n" }, delayMs: { plan: windowMs + 30_000 } } }), { mode: 0o600 });
  const { table } = await writeAgentsTable({ claude: await claudeInstallation([process.execPath, FAKE_CLAUDE_CLI, "script", marker, script], { timeoutMs: windowMs + 60_000, killGraceMs: 50 }) }, dir);
  const { config, resolution } = await resolveAgent(table, { agent: "claude" });
  const contract: LoopContract = {
    objective: { taskId: "task-1", goal: "Set answer.txt to 42", successCondition: "answer is 42", nonGoals: [] },
    context: { repoPath: repo, targetPaths: ["answer.txt"], relevantDocs: [], buildTestCommands: ["true"], constraints: [] },
    executionPolicy: { autonomyLevel: "L2", maxAttempts: 1, perAttemptTimeoutMs: windowMs + 60_000, totalRuntimeBudgetMs: windowMs + 120_000, tokenBudget: 1_000, worktreeRequired: true, partialOutcomeRecoveryWindowMs: 100 },
    safetyPolicy: { allowlistPaths: ["answer.txt"], denylistPaths: [], maxFilesTouched: 2, humanGateConditions: [] },
    verification: { verifierType: "agent", requiredChecks: ["true"], rejectOn: ["failure"], evidenceRequired: [] },
    escalationAndExit: { escalationTargets: [], pauseOn: [], stopOn: [], terminalStates: ["succeeded", "blocked_waiting_human", "exhausted", "cancelled", "failed"] },
  };
  const envelope = startEnvelope({ sourceDir, targetRepo: repo, contract, agent: resolution.selection, configHash: resolution.configHash });
  const controlDir = join(sourceDir, "control");
  await ensurePrivateDirectory(sourceDir, controlDir);
  await atomicReplacePrivateFile(sourceDir, join(controlDir, "config.json"), Buffer.from(canonicalJson(config)));
  await atomicReplacePrivateFile(sourceDir, join(controlDir, "envelope.json"), Buffer.from(canonicalJson(envelope)));
  await writeAccepted(sourceDir, { protocol: 1, envelopeHash: canonicalHash(envelope), executionId: "execution-1", configHash: resolution.configHash, generation: 1, acceptedAt: new Date().toISOString(), launch: "intended", worker: null });
  const worker = spawn(process.execPath, ["--import", "tsx", resolve("src/control/worker.ts"), "--source-dir", sourceDir, "--execution-id", "execution-1", "--nonce", "nonce-1"], { stdio: "ignore" });
  const exited = new Promise<number | null>((done) => worker.once("exit", done));
  for (let i = 0; i < 300; i++) {
    try { if ((JSON.parse(await readFile(join(controlDir, "processes.json"), "utf8")) as unknown[]).length > 0) break; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 2_000)); // past start-up work
  const before = await cpuSeconds(worker.pid!);
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, windowMs));
  const after = await cpuSeconds(worker.pid!);
  const elapsed = Date.now() - t0;
  console.log(JSON.stringify({ windowMs: elapsed, workerCpuMs: Math.round((after - before) * 1000), cpuPercent: Number((100 * (after - before) * 1000 / elapsed).toFixed(3)) }));
  await requestHandoff(envelope, { protocol: 1, requestId: "request-1", runId: "run-1", generation: 1, reason: "shutdown", deadlineAt: new Date(Date.now() + 150).toISOString() });
  console.log(JSON.stringify({ exit: await exited }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
