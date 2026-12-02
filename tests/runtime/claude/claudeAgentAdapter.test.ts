import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentError, type MaterializedAgentConfigV1 } from "../../../src/agents/types.js";
import { proveStopped, type StopProofRecord } from "../../../src/control/stopProof.js";
import { ClaudeAgentAdapter, ClaudePhaseAborted, claudeRunnerPath, readObservedTokens } from "../../../src/runtime/claude/claudeAgentAdapter.js";
import type { AttemptContext } from "../../../src/runtime/types.js";
import { codexFixture } from "../codex/fixture.js";

// Orca agent selection (2026-09-26), spec §4.7 and §9 criteria 3, 4, 5: ClaudeAgentAdapter drives the
// claude CLI (here tests/fixtures/fake-claude-cli.mjs) through scripts/claude-phase-runner.mjs in a
// registered process group. These criteria exist because the older SubprocessClaudeAdapter never
// registered anything, which made the control stop proof hold vacuously (spec §1.2).
// *** ERRATUM (consolidation step 1, 2026-10-01, Orca session be653b22, ruling R5) -- SubprocessClaudeAdapter no longer exists: it was deleted in
// consolidation step 1 (ccloop spec 2026-10-01-claude-adapter-consolidation-step1-design.md); its runner-level criteria moved unchanged to
// tests/runtime/claude/claudePhaseRunner.test.ts, and ClaudeAgentAdapter is the only claude adapter. ***
const exec = promisify(execFile);
const fakeCli = fileURLToPath(new URL("../../fixtures/fake-claude-cli.mjs", import.meta.url));
const alive = async (pid: number) => exec("ps", ["-o", "stat=", "-p", String(pid)]).then((r) => r.stdout.trim().length > 0 && !r.stdout.trim().startsWith("Z"), () => false);
const pgidOf = async (pid: number) => Number((await exec("ps", ["-o", "pgid=", "-p", String(pid)])).stdout.trim());
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function fixture(mode: "ok" | "hang" | "grandchild" | "usage-then-hang" | "start-then-hang" | "write-then-hang" | "write-quiet-then-hang" | "write-ignore-term" | "write-then-fail" | "answer-then-linger" | "answer-then-gated-exit" | "reported", selection: Partial<MaterializedAgentConfigV1["selection"]> = {}, installation: Partial<MaterializedAgentConfigV1["installation"]> = {}) {
  const f = await codexFixture("unused");
  const marker = join(f.dir, "claude-marker.json");
  cleanup.push(async () => {
    for (const path of [marker, `${marker}.grandchild`]) {
      try {
        const raw = await readFile(path, "utf8");
        const pid = path === marker ? JSON.parse(raw).pid as number : Number(raw);
        if (await alive(pid)) process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(f.dir, { recursive: true, force: true });
  });
  const config: MaterializedAgentConfigV1 = {
    schema: "ccloop-agent-config-v1",
    kind: "claude",
    installation: { kind: "claude", command: [process.execPath, fakeCli, mode, marker], version: "9.9.9-fake", configDir: null, timeoutMs: 20_000, killGraceMs: 300, ...installation },
    selection: { agent: "claude", model: "claude-opus-5-5", contextWindow: "agent-default", ...selection },
  };
  const context: AttemptContext = { ...f.context };
  return { ...f, marker, config, context };
}

const argvLines = async (marker: string): Promise<string[][]> =>
  (await readFile(`${marker}.argv`, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);

function observeRunnerLifecycle(f: Awaited<ReturnType<typeof fixture>>): string {
  const path = join(f.dir, "runner-lifecycle.jsonl");
  const previous = process.env.CCLOOP_CLAUDE_TEST_LIFECYCLE_PATH;
  process.env.CCLOOP_CLAUDE_TEST_LIFECYCLE_PATH = path;
  cleanup.push(async () => {
    if (previous === undefined) delete process.env.CCLOOP_CLAUDE_TEST_LIFECYCLE_PATH;
    else process.env.CCLOOP_CLAUDE_TEST_LIFECYCLE_PATH = previous;
  });
  return path;
}

async function waitForRunnerInnerExit(path: string, code: number | null, signal: string | null): Promise<void> {
  await expect.poll(async () => {
    try {
      return (await readFile(path, "utf8")).split("\n").filter(Boolean).some((line) => {
        const event = JSON.parse(line) as { event?: string; code?: number | null; signal?: string | null };
        return event.event === "inner-exit" && event.code === code && event.signal === signal;
      });
    } catch { return false; }
  }, { timeout: 10_000 }).toBe(true);
}

describe("ClaudeAgentAdapter (Orca agent selection, spec §4.7)", () => {
  it("finds the phase runner script from the source tree", () => {
    expect(existsSync(claudeRunnerPath())).toBe(true);
  });

  it("passes the selected model to the claude CLI and returns the structured answer with its usage", async () => {
    const f = await fixture("ok");
    const plan = await new ClaudeAgentAdapter(f.config).plan(f.context);
    expect(plan).toMatchObject({ summary: "fixture", primaryTargetPaths: ["answer.txt"], tokenUsage: 15 });
    const [argv] = await argvLines(f.marker);
    // Rewritten for Orca claude stream usage (2026-09-27, spec §5.3, named by the human with the spec): the runner now
    // asks for stream-json with --verbose and --include-partial-messages, which moves --model and the prompt two places.
    expect(argv!.slice(0, 6)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--json-schema"]);
    expect(argv!.slice(7, 9)).toEqual(["--model", "claude-opus-5-5"]);
    expect(argv).toHaveLength(10);
    expect(argv![9]).toContain("Plan one isolated L2 attempt for task codex-test.");
  });

  it("selects the 1M context window by the [1m] model suffix", async () => {
    const f = await fixture("ok", { contextWindow: 1_000_000 });
    await new ClaudeAgentAdapter(f.config).plan(f.context);
    const [argv] = await argvLines(f.marker);
    // Rewritten for Orca claude stream usage (2026-09-27, spec §5.3, named by the human with the spec): the runner now
    // asks for stream-json with --verbose and --include-partial-messages, which moves --model and the prompt two places.
    expect(argv!.slice(7, 9)).toEqual(["--model", "claude-opus-5-5[1m]"]);
  });

  it("refuses at construction a context window the claude CLI cannot express", async () => {
    const f = await fixture("ok", { contextWindow: 200_000 });
    let caught: unknown;
    try { new ClaudeAgentAdapter(f.config); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe("agent-context-unsupported");
  });

  it("sets CLAUDE_CONFIG_DIR only when the installation names a configDir", async () => {
    const withDir = await fixture("ok", {}, { configDir: "/tmp/ccloop-claude-config-fixture" });
    await new ClaudeAgentAdapter(withDir.config).plan(withDir.context);
    expect(JSON.parse(await readFile(withDir.marker, "utf8")).claudeConfigDir).toBe("/tmp/ccloop-claude-config-fixture");
    const inherited = await fixture("ok");
    await new ClaudeAgentAdapter(inherited.config).plan(inherited.context);
    expect(JSON.parse(await readFile(inherited.marker, "utf8")).claudeConfigDir).toBe(process.env.CLAUDE_CONFIG_DIR ?? null);
  });

  it("keeps private per-call evidence and does not record the environment in request.json", async () => {
    const f = await fixture("ok");
    await new ClaudeAgentAdapter(f.config).plan(f.context);
    const root = join(f.context.runDir, "claude", "1", "plan");
    const [call] = await readdir(root);
    const dir = join(root, call!);
    // Orca claude stream usage (2026-09-27), spec §3.1(6), controller ruling in the round's ledger (sixth named
    // rewrite): the runner writes its observation during every phase, so a completed call keeps it too; the 0600
    // loop below now pins it.
    // Ruling: human approved rewriting all necessary criteria (Orca session 9ec98639, 2026-10-21): a phase call also keeps the
    // runner's failure-cause signals (failure-causes spec §3 claude).
    expect((await readdir(dir)).sort()).toEqual(["claude-signals.json", "observed-usage.json", "outcome.json", "process.json", "request.json", "stderr.log", "stdout.json", "transcript.jsonl", "usage.json"]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    for (const name of await readdir(dir)) expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
    const request = await readFile(join(dir, "request.json"), "utf8");
    expect(JSON.parse(request)).toMatchObject({ phase: "plan", attempt: 1, worktreePath: f.context.worktreePath });
    expect(request).not.toContain("CCLOOP_CLAUDE");
    expect(JSON.parse(await readFile(join(dir, "outcome.json"), "utf8"))).toMatchObject({ reason: "completed", extraArgs: ["--model", "claude-opus-5-5"], claudeCommand: f.config.installation.command });
  });

  it("times out a hanging CLI by itself and leaves no process of the group behind", async () => {
    const f = await fixture("hang", {}, { timeoutMs: 500 });
    await expect(new ClaudeAgentAdapter(f.config).plan(f.context)).rejects.toThrow(/^claude-timeout: /);
    const { pid } = JSON.parse(await readFile(f.marker, "utf8"));
    await expect.poll(() => alive(pid), { timeout: 2000 }).toBe(false);
  }, 10_000);

  // §0.2 P23 m6: the timeout is min(installation.timeoutMs, remaining budget), not the installation value
  // alone. installation.timeoutMs is deliberately generous (20s) here; only the tiny remaining budget can
  // explain a timeout this fast. Mutation Mbudget: drop the Math.min down to installation.timeoutMs alone.
  it("caps the timeout by the remaining runtime budget, not just the installation's timeoutMs", async () => {
    const f = await fixture("hang", {}, { timeoutMs: 20_000 });
    const context: AttemptContext = {
      ...f.context,
      state: { ...f.context.state, budgetSnapshot: { ...f.context.state.budgetSnapshot, timeRemainingMs: 300 } },
    };
    const startedAt = Date.now();
    await expect(new ClaudeAgentAdapter(f.config).plan(context)).rejects.toThrow(/^claude-timeout: /);
    expect(Date.now() - startedAt).toBeLessThan(5000);
  }, 10_000);

  // §9 criterion 3 — the vacuous-stop-proof regression. Mutation: delete the onProcessRegistered call.
  it("registers the runner's process group, so the stop proof refuses while that group is alive", async () => {
    const f = await fixture("hang");
    const sourceDir = join(f.dir, "source");
    await mkdir(join(sourceDir, "control"), { recursive: true });
    await mkdir(join(sourceDir, "run"));
    await writeFile(join(sourceDir, "run", "owner-record.json"), JSON.stringify({
      runId: "task-1", logicalSessionId: "session-1", currentOwnerEpoch: 1, currentProcessInstanceId: "process-1",
      lastAffirmedAt: new Date().toISOString(), ownerStatus: "current", supersededByEpoch: null, leaseAffirmedAt: null,
    }));
    const processesPath = join(sourceDir, "control", "processes.json");
    await writeFile(processesPath, "[]\n");
    const record: StopProofRecord = {
      sourceDir,
      accepted: {
        protocol: 1, envelopeHash: "a".repeat(64), executionId: "execution-1", configHash: "b".repeat(64), generation: 2,
        acceptedAt: new Date().toISOString(), launch: "sealed", worker: { pid: process.pid, startedAt: new Date().toISOString(), nonce: "nonce-1" },
      },
    };
    const abort = new AbortController();
    // The same file shape the control worker's registerProcess keeps (src/control/worker.ts).
    const context: AttemptContext = {
      ...f.context,
      abortSignal: abort.signal,
      onProcessRegistered: async (registration) => {
        const existing = JSON.parse(await readFile(processesPath, "utf8")) as unknown[];
        await writeFile(processesPath, JSON.stringify([...existing, { ...registration, registeredAt: new Date().toISOString() }]));
      },
    };
    const running = new ClaudeAgentAdapter(f.config).plan(context);
    await expect.poll(() => existsSync(`${f.marker}.argv`), { timeout: 5000 }).toBe(true);
    await expect.poll(() => readFile(f.marker, "utf8").then(() => true, () => false), { timeout: 2000 }).toBe(true);
    const registered = JSON.parse(await readFile(processesPath, "utf8")) as Array<{ pid: number; pgid: number; phase: string }>;
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({ phase: "plan" });
    expect(registered[0]!.pgid).toBe(registered[0]!.pid);
    const cliPid = JSON.parse(await readFile(f.marker, "utf8")).pid as number;
    expect(await pgidOf(cliPid)).toBe(registered[0]!.pgid);
    expect(await proveStopped(record, { graceMs: 20 })).toBeNull();
    abort.abort();
    const error = await running.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudePhaseAborted);
    expect((error as ClaudePhaseAborted).observedTokens).toBeNull();
    // Control: once the registered group is gone the same record does prove the stop.
    await expect.poll(async () => (await proveStopped(record, { graceMs: 20 }))?.isolated ?? false, { timeout: 3000 }).toBe(true);
  }, 20_000);

  // §9 criterion 4 — the prompt is written only after registration returns. Held on a test-controlled
  // promise, not on kill timing. Mutation: move `await writeRequest()` above `await context.onProcessRegistered`.
  it("writes nothing to the runner until the registration callback has returned", async () => {
    const f = await fixture("ok");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let beforeRelease: { cliStarted: boolean; requestWritten: boolean } | undefined;
    const root = join(f.context.runDir, "claude", "1", "plan");
    const context: AttemptContext = {
      ...f.context,
      onProcessRegistered: async () => {
        // Give a runner that did receive its request ample time to start the CLI (it takes well under a second).
        let cliStarted = false;
        for (const deadline = Date.now() + 3000; Date.now() < deadline && !cliStarted; await sleep(50)) cliStarted = existsSync(`${f.marker}.argv`);
        const [call] = await readdir(root);
        beforeRelease = { cliStarted, requestWritten: existsSync(join(root, call!, "request.json")) };
        await gate;
      },
    };
    const running = new ClaudeAgentAdapter(f.config).plan(context);
    await expect.poll(() => beforeRelease, { timeout: 8000 }).toBeDefined();
    expect(beforeRelease).toEqual({ cliStarted: false, requestWritten: false });
    release();
    expect(await running).toMatchObject({ summary: "fixture" });
    expect(await argvLines(f.marker)).toHaveLength(1);
  }, 20_000);

  // §9 criterion 5 — stopping kills the whole group, including the CLI's own child (the runner's
  // grandchild, spec M9). Mutation: in `kill`, signal `child.pid` instead of `-child.pid`.
  it("kills the runner's grandchild within killGraceMs of an abort", async () => {
    const f = await fixture("grandchild");
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await expect.poll(() => readFile(`${f.marker}.grandchild`, "utf8").then(Number, () => 0), { timeout: 5000 }).toBeGreaterThan(0);
    const grandchild = Number(await readFile(`${f.marker}.grandchild`, "utf8"));
    const registered = JSON.parse(await readFile(join((await readdir(join(f.context.runDir, "claude", "1", "execute"))).map((call) => join(f.context.runDir, "claude", "1", "execute", call))[0]!, "process.json"), "utf8")) as { pgid: number };
    expect(await pgidOf(grandchild)).toBe(registered.pgid);
    expect(await alive(grandchild)).toBe(true);
    abort.abort();
    expect(await running).toBeNull();
    await expect.poll(() => alive(grandchild), { timeout: f.config.installation.killGraceMs + 500 }).toBe(false);
  }, 20_000);
});

// Orca claude stream usage (2026-09-27), spec §3.2 and §5.2 N2-N5, N9: an aborted phase reports what claude streamed.
describe("ClaudeAgentAdapter, usage observed before an abort (Orca claude stream usage)", () => {
  const abortWhenObserved = async (f: Awaited<ReturnType<typeof fixture>>, phase: "plan" | "execute", closed = true) => {
    const abort = new AbortController();
    const running = phase === "plan" ? new ClaudeAgentAdapter(f.config).plan({ ...f.context, abortSignal: abort.signal }) : new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    const root = join(f.context.runDir, "claude", String(f.context.attempt), phase);
    let observed = "";
    // Orca claude stream usage (2026-09-27), final-review ruling in the round's ledger: wait until the fake's message is closed (openMessage false), not merely until the file exists -- message_start and the tail are separate writes, so an existence wait can abort at the 1103 snapshot.
    await expect.poll(async () => {
      try {
        const [call] = await readdir(root);
        observed = join(root, call!, "observed-usage.json");
        if (!closed) return existsSync(observed);
        return JSON.parse(await readFile(observed, "utf8")).openMessage === false;
      } catch { return false; }
    }, { timeout: 10_000 }).toBe(true);
    abort.abort();
    return { outcome: await running.then((value) => ({ value }), (error: unknown) => ({ error })), observed };
  };

  it("N2: a phase aborted after a closed message reports that message's final usage as a lower bound", async () => {
    const f = await fixture("usage-then-hang");
    const { outcome, observed } = await abortWhenObserved(f, "plan");
    expect((outcome as { error: unknown }).error).toBeInstanceOf(ClaudePhaseAborted);
    expect(((outcome as { error: ClaudePhaseAborted }).error).observedTokens).toBe(1109);
    expect(JSON.parse(await readFile(observed, "utf8"))).toMatchObject({ total: 1109, openMessage: false, lowerBound: true });
  }, 20_000);

  it("N3: a phase aborted inside a message reports that message's opening snapshot and says a message was open", async () => {
    const f = await fixture("start-then-hang");
    const { outcome, observed } = await abortWhenObserved(f, "plan", false);
    expect(((outcome as { error: ClaudePhaseAborted }).error).observedTokens).toBe(1103);
    expect(JSON.parse(await readFile(observed, "utf8"))).toMatchObject({ total: 1103, openMessage: true });
  }, 20_000);

  it("N4: an aborted execute that observed usage throws it instead of answering null", async () => {
    const f = await fixture("usage-then-hang");
    const { outcome } = await abortWhenObserved(f, "execute");
    expect("error" in outcome).toBe(true);
    expect(((outcome as { error: ClaudePhaseAborted }).error).observedTokens).toBe(1109);
  }, 20_000);

  it("N9b: the observation lands in the call's evidence directory and nothing new appears in the worktree", async () => {
    const f = await fixture("usage-then-hang");
    const before = (await exec("git", ["status", "--porcelain"], { cwd: f.context.worktreePath })).stdout;
    const { observed } = await abortWhenObserved(f, "plan");
    expect(observed.startsWith(join(f.context.runDir, "claude"))).toBe(true);
    expect((await exec("git", ["status", "--porcelain"], { cwd: f.context.worktreePath })).stdout).toBe(before);
  }, 20_000);

  it("N5b: reads no usage from a missing, corrupt, zero or foreign observation file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claude-observed-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "observed-usage.json");
    expect(await readObservedTokens(path)).toBeNull();
    for (const body of ["{", JSON.stringify({ schema: "ccloop-claude-observed-usage-v1", total: 0 }), JSON.stringify({ schema: "other", total: 5 }), JSON.stringify({ schema: "ccloop-claude-observed-usage-v1", total: 1.5 })]) {
      await writeFile(path, body);
      expect(await readObservedTokens(path)).toBeNull();
    }
    await writeFile(path, JSON.stringify({ schema: "ccloop-claude-observed-usage-v1", total: 42 }));
    expect(await readObservedTokens(path)).toBe(42);
  });
});

// Consolidation step 1 (ccloop spec 2026-10-01-claude-adapter-consolidation-step1-design.md §5, §7.3, §7.4; ruling R5).
describe("ClaudeAgentAdapter, the execute result written after a stop (consolidation step 1)", () => {
  const withWindow = (f: Awaited<ReturnType<typeof fixture>>, windowMs: number): AttemptContext => ({
    ...f.context,
    contract: { ...f.context.contract, executionPolicy: { ...f.context.contract.executionPolicy, partialOutcomeRecoveryWindowMs: windowMs } },
  });
  const waitFor = (path: string) => expect.poll(() => existsSync(path), { timeout: 10_000 }).toBe(true);

  it("rewritten (R5) from SubprocessClaudeAdapter's large-partial criterion: an aborted execute with a changed worktree returns the runner's partial", async () => {
    const f = await fixture("write-quiet-then-hang");
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.wrote`);
    abort.abort();
    const result = await running;
    expect(result).toMatchObject({ completionStatus: "partial", failureType: "timeout", changedFiles: ["partial.txt"] });
    expect(result!.diffPatch).toContain("diff --git a/partial.txt b/partial.txt");
    expect(result!.diffPatch.length).toBeGreaterThan(350_000);
    // No observation (no stream event was emitted): tokenUsage stays absent, never 0 (spec §5.2).
    expect("tokenUsage" in result!).toBe(false);
  }, 20_000);

  it("a returned partial carries the usage observed before the stop", async () => {
    const f = await fixture("write-then-hang");
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.wrote`);
    const root = join(f.context.runDir, "claude", String(f.context.attempt), "execute");
    // As abortWhenObserved: wait until the fake's message is closed (openMessage false), not merely until the file exists.
    await expect.poll(async () => {
      try {
        const [call] = await readdir(root);
        return JSON.parse(await readFile(join(root, call!, "observed-usage.json"), "utf8")).openMessage === false;
      } catch { return false; }
    }, { timeout: 10_000 }).toBe(true);
    abort.abort();
    const result = await running;
    expect(result).toMatchObject({ completionStatus: "partial", changedFiles: ["partial.txt"] });
    expect(result!.tokenUsage).toBe(1109);
  }, 20_000);

  it("an execute stopped by the adapter's own timeout returns the partial", async () => {
    const f = await fixture("write-quiet-then-hang", {}, { timeoutMs: 1_500 });
    const result = await new ClaudeAgentAdapter(f.config).execute(f.context);
    expect(result).toMatchObject({ completionStatus: "partial", failureType: "timeout" });
  }, 20_000);

  it("the partial still arrives when the recovery window is longer than killGraceMs", async () => {
    const f = await fixture("write-ignore-term", {}, { killGraceMs: 300 });
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...withWindow(f, 3_000), abortSignal: abort.signal });
    await waitFor(`${f.marker}.wrote`);
    abort.abort();
    const result = await running;
    expect(result).toMatchObject({ completionStatus: "partial", changedFiles: ["partial.txt"] });
    const { pid } = JSON.parse(await readFile(f.marker, "utf8")) as { pid: number };
    await expect.poll(() => alive(pid), { timeout: 2_000 }).toBe(false);
  }, 30_000);

  // Same class as the codex runner's (Orca session f2558b8e): when the grace period runs out the adapter sends SIGKILL and
  // finish() at once sends another. When the group has died in between but is not yet reaped, macOS answers kill() on it with
  // EPERM (probe: SIGKILL a detached `sleep`, block the loop, kill again -> EPERM; after reaping -> ESRCH). Taking that for an
  // I/O failure rewrote the stop already decided (here: aborted) as io-error. The double SIGKILL needs a runner that outlives
  // the grace (a starved or wedged one; ours answers a plan's SIGTERM at once), so the runner is SIGSTOPped before the abort:
  // it cannot act on SIGTERM, and SIGKILL still ends it. The stub delivers the real signal and answers every group kill after
  // the first SIGKILL with EPERM, so the race is taken every time.
  it("keeps the abort when the dead, unreaped group answers the follow-up kill with EPERM", async () => {
    const f = await fixture("hang", {}, { killGraceMs: 300 });
    const real = process.kill.bind(process);
    const killed = new Set<number>();
    let eperm = 0;
    const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid < 0 && killed.has(pid)) { eperm++; try { real(pid, signal); } catch { /* already gone */ } throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" }); }
      if (pid < 0 && signal === "SIGKILL") killed.add(pid);
      return real(pid, signal);
    }) as typeof process.kill);
    try {
      const abort = new AbortController();
      const running = new ClaudeAgentAdapter(f.config).plan({ ...f.context, abortSignal: abort.signal }).then((value) => ({ value }), (error: unknown) => ({ error }));
      await waitFor(f.marker);
      const root = join(f.runDir, "claude", "1", "plan");
      const [call] = await readdir(root);
      const { pid } = JSON.parse(await readFile(join(root, call!, "process.json"), "utf8")) as { pid: number };
      process.kill(pid, "SIGSTOP");
      abort.abort();
      await running;
      expect(eperm, "precondition: a kill after the group's SIGKILL was answered with EPERM").toBeGreaterThan(0);
      const outcome = JSON.parse(await readFile(join(root, call!, "outcome.json"), "utf8"));
      expect(outcome.reason).toBe("aborted");
      expect(outcome.ioError).toBeUndefined();
    } finally { spy.mockRestore(); }
  }, 30_000);

  it("rewritten (R5) from SubprocessClaudeAdapter's partial-outcome criterion: a runner that fails during execute returns its partial", async () => {
    const f = await fixture("write-then-fail");
    const result = await new ClaudeAgentAdapter(f.config).execute(f.context);
    expect(result).toMatchObject({ completionStatus: "partial", failureType: "error", changedFiles: ["partial.txt"] });
  }, 20_000);

  it("a complete answer written after a stop is returned for execute", async () => {
    const f = await fixture("answer-then-linger");
    const lifecycle = observeRunnerLifecycle(f);
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.answered`);
    await waitForRunnerInnerExit(lifecycle, 0, null);
    abort.abort();
    const result = await running;
    expect(result).toMatchObject({ changedFiles: ["answer.txt"] });
    expect("completionStatus" in result!).toBe(false);
  }, 20_000);

  // Spec §5.2: "A result that already carries tokenUsage is left as it is." The runner turns the answer's envelope
  // usage (12 + 3) into tokenUsage 15, while the call's observation holds the closed message's 1109.
  it("a result written after a stop that already carries tokenUsage keeps it", async () => {
    const f = await fixture("answer-then-linger");
    const lifecycle = observeRunnerLifecycle(f);
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.answered`);
    const root = join(f.context.runDir, "claude", String(f.context.attempt), "execute");
    // The observation that differs is really there before the stop, so an overwrite would be seen.
    await expect.poll(async () => {
      const [call] = await readdir(root);
      return readObservedTokens(join(root, call!, "observed-usage.json"));
    }, { timeout: 10_000 }).toBe(1109);
    await waitForRunnerInnerExit(lifecycle, 0, null);
    abort.abort();
    const result = await running;
    expect(result!.tokenUsage).toBe(15);
  }, 20_000);

  it("keeps explicit usage after a gated CLI exits zero and the runner observes that exit", async () => {
    const f = await fixture("answer-then-gated-exit");
    const lifecycle = observeRunnerLifecycle(f);
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.answered`);
    const root = join(f.context.runDir, "claude", String(f.context.attempt), "execute");
    await expect.poll(async () => {
      try {
        const [call] = await readdir(root);
        return readObservedTokens(join(root, call!, "observed-usage.json"));
      } catch { return null; }
    }, { timeout: 10_000 }).toBe(1109);
    await writeFile(`${f.marker}.release-exit`, "1");
    await waitForRunnerInnerExit(lifecycle, 0, null);
    abort.abort();
    const result = await running;
    expect(result).toMatchObject({ changedFiles: ["answer.txt"], tokenUsage: 15 });
    expect(result).not.toHaveProperty("completionStatus");
  }, 20_000);

  it("does not accept a streamed answer from a CLI killed before exit", async () => {
    const f = await fixture("answer-then-gated-exit");
    const lifecycle = observeRunnerLifecycle(f);
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).execute({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.answered`);
    const root = join(f.context.runDir, "claude", String(f.context.attempt), "execute");
    await expect.poll(async () => {
      try {
        const [call] = await readdir(root);
        return readObservedTokens(join(root, call!, "observed-usage.json"));
      } catch { return null; }
    }, { timeout: 10_000 }).toBe(1109);
    abort.abort();
    const error = await running.then(() => { throw new Error("resolved"); }, (e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudePhaseAborted);
    expect((error as ClaudePhaseAborted).observedTokens).toBe(1109);
    await waitForRunnerInnerExit(lifecycle, null, "SIGTERM");
    const [call] = await readdir(root);
    expect(JSON.parse(await readFile(join(root, call!, "outcome.json"), "utf8"))).toMatchObject({ reason: "aborted", code: 1, signal: null });
    expect(await readFile(join(root, call!, "stdout.json"), "utf8")).toBe("");
  }, 20_000);

  it("a plan stopped after its answer still throws ClaudePhaseAborted", async () => {
    const f = await fixture("answer-then-linger");
    const lifecycle = observeRunnerLifecycle(f);
    const abort = new AbortController();
    const running = new ClaudeAgentAdapter(f.config).plan({ ...f.context, abortSignal: abort.signal });
    await waitFor(`${f.marker}.answered`);
    await waitForRunnerInnerExit(lifecycle, 0, null);
    abort.abort();
    const error = await running.then(() => { throw new Error("resolved"); }, (e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudePhaseAborted);
  }, 20_000);
});

describe("Claude execute shares the strict result contract", () => {
  it("rejects a successful process whose execute result has flattened taskResult fields", async () => {
    const f = await fixture("reported");
    await writeFile(`${f.marker}.reported.json`, JSON.stringify({ schema: "task-result-v1", goal: "ship", completedWork: ["done"] }));
    const error = await new ClaudeAgentAdapter(f.config).execute(f.context).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/claude-result-invalid/);
    expect((error as { observedTokens?: unknown }).observedTokens).toBe(15);
  });

  it("keeps the runner's usage and an optional nested taskResult on a valid execute", async () => {
    const f = await fixture("reported");
    const report = { schema: "task-result-v1", goal: "ship", completedWork: ["done"] };
    await writeFile(`${f.marker}.reported.json`, JSON.stringify({ taskResult: report }));
    const result = await new ClaudeAgentAdapter(f.config).execute(f.context);
    expect(result).toMatchObject({ changedFiles: ["answer.txt"], taskResult: report, tokenUsage: 15 });
    expect(result!.usageEvidence).toBeDefined();
  });
});
