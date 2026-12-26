// What an attempt changed is what git shows, never what the agent says (spec 2026-12-26-observed-execution-design.md §2.2, I1-I9;
// the person approved the design and rewriting its criteria on 2026-12-26, Orca tester issue 821).
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { runLoop } from "../../src/controller/runLoop.js";
import type { LoopContract } from "../../src/contract/schema.js";
import type { AttemptContext, ExecuteAnswer, ExecutionResult, RuntimeAdapter, VerificationResult } from "../../src/runtime/types.js";
import { foldAgentCommits, markStart, observeWorktree, PATCH_LIMIT_BYTES, readPatch } from "../../src/workspace/worktreeTree.js";
import { createContract, createRepo } from "./optionalFixture.js";
import { git, multiRepoWorld } from "./multiRepoFixture.js";

const approved: VerificationResult = { approved: true, rejectCategory: "", primaryTargetPaths: [], failingCommand: null, safeToRetry: false, evidence: [], pauseSignals: [], stopSignals: [] };
const answer = (extra: object = {}) => ({ commandOutputs: [], stdoutStderrLog: "", ...extra }) as ExecuteAnswer;
const partial = (failureMessage: string) => answer({ completionStatus: "partial", failureType: "error", failureMessage });
const put = async (root: string, path: string, text = "x\n") => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
type Phases = { execute: (context: AttemptContext) => Promise<ExecuteAnswer>; verify?: (context: AttemptContext) => Promise<Partial<VerificationResult> | void> };

async function run(phases: Phases, change: (contract: LoopContract) => void = () => {}, given?: LoopContract) {
  const contract = given ?? createContract(await createRepo(), ["true"]);
  contract.verification.verifierType = "agent";
  change(contract);
  const runDir = await mkdtemp(join(tmpdir(), "ccloop-observed-"));
  const seen: { verified?: ExecutionResult } = {};
  const adapter: RuntimeAdapter = {
    plan: async () => ({ summary: "s", primaryTargetPaths: [] }),
    execute: phases.execute,
    verify: async (context) => { seen.verified = structuredClone(context.execution!); return { ...approved, tokenUsage: 3, ...await phases.verify?.(context) }; },
  };
  const state = await runLoop(contract, runDir, adapter);
  const stored = async (name: string) => readFile(join(runDir, "attempts", "1", name), "utf8").catch(() => null);
  const execution = await stored("execution.json");
  return { state, seen, runDir, execution: execution === null ? null : JSON.parse(execution) as ExecutionResult, patch: await stored("diff.patch") };
}

describe("I1: a denylisted path is gated without being reported, and its content is not stored", () => {
  it("written by execute", async () => {
    const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/index.ts"); await put(c.worktreePath, ".env", "TOKEN=abc\n"); return answer(); } });
    expect(got.state).toMatchObject({ status: "blocked_waiting_human", stopReason: "denylist match: .env" });
    expect(got.seen.verified).toBeUndefined();
    expect(got.execution!.changedFiles).toEqual([".env", "src/index.ts"]);
    expect(JSON.stringify(got.execution) + got.patch).not.toContain("TOKEN");
  });
  it("written while verify ran", async () => {
    const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/index.ts"); return answer(); }, verify: async (c) => put(c.worktreePath, ".env") });
    expect(got.state).toMatchObject({ status: "blocked_waiting_human", stopReason: "denylist match: .env" });
  });
});

it("what a check leaves behind does not take a rejected attempt's retry away, and gates an approved one", async () => {
  let attempts = 0;
  const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/index.ts"); return answer(); }, verify: async (c) => {
    await put(c.worktreePath, "coverage/lcov.info");
    return ++attempts === 1 ? { approved: false, rejectCategory: "tests", safeToRetry: true } : {};
  } });
  expect(attempts).toBe(2);
  expect(got.state).toMatchObject({ status: "blocked_waiting_human", stopReason: "allowlist miss: coverage/lcov.info" });
});

it("judges the tree that is published: a file verify removed does not count against the limit", async () => {
  const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/draft.ts"); return answer(); }, verify: async (c) => {
    await rm(join(c.worktreePath, "src/draft.ts"));
    await put(c.worktreePath, "src/index.ts");
  } }, (contract) => { contract.safetyPolicy.allowlistPaths = ["src/**"]; contract.safetyPolicy.maxFilesTouched = 1; });
  expect(got.state).toMatchObject({ status: "succeeded" });
});

describe("I3: unfinished work", () => {
  it("with changes goes to verify, which decides", async () => {
    const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/index.ts"); return partial("the docs"); } });
    expect(got.seen.verified).toMatchObject({ completionStatus: "partial", failureMessage: "the docs", changedFiles: ["src/index.ts"] });
    expect(got.state.status).toBe("succeeded");
  });
  it("with changes only in an extra worktree goes to verify", async () => {
    const { contract } = await multiRepoWorld([{ key: "lib" }]);
    const got = await run({ execute: async (c) => { await put(c.extraWorktrees!.find((extra) => extra.key === "lib")!.worktreePath, "lib/a.txt"); return partial("the docs"); } }, undefined, contract);
    expect(got.seen.verified).toBeDefined();
    expect(got.state.status).toBe("succeeded");
  });
  it("without changes fails with what the agent said", async () => {
    const got = await run({ execute: async () => partial("no database to migrate") });
    expect(got.seen.verified).toBeUndefined();
    expect(got.state).toMatchObject({ status: "failed", stopReason: expect.stringContaining("no database to migrate") });
  });
});

it("I4: a list and a patch in the answer change nothing that is judged, stored or verified", async () => {
  const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/new.ts", "new\n"); return answer({ changedFiles: ["docs/claimed.md"], diffPatch: "claimed" }); } });
  expect(got.state.status).toBe("succeeded");
  expect(got.execution!.changedFiles).toEqual(["src/new.ts"]);
  expect(got.seen.verified!.diffPatch).toContain("+++ b/src/new.ts");
  expect(got.patch).toContain("+new");
  expect(got.patch).not.toContain("claimed");
});

const agentCommits = async (root: string) => { await git(root, "add", "-A"); await git(root, "-c", "user.name=a", "-c", "user.email=a@invalid", "commit", "-m", "agent"); };
it("I5: what the agent committed and then deleted is in no published history", async () => {
  const contract = createContract(await createRepo(), ["true"]);
  const got = await run({ execute: async (c) => {
    await git(c.worktreePath, "checkout", "-b", "agents-own");
    await put(c.worktreePath, ".env", "TOKEN=abc\n"); await agentCommits(c.worktreePath);
    await rm(join(c.worktreePath, ".env")); await put(c.worktreePath, "src/index.ts"); await agentCommits(c.worktreePath);
    return answer();
  } }, undefined, contract);
  expect(got.state.status).toBe("succeeded");
  // The branch it made is its own and stays where it left it.
  expect((await git(contract.context.repoPath, "log", "--format=%s", "agents-own")).trim()).toBe("agent\nagent\ninit");
  const ref = (await git(contract.context.repoPath, "for-each-ref", "--format=%(refname)", "refs/ccloop")).trim();
  expect((await git(contract.context.repoPath, "log", "--format=", "--name-only", ref)).trim().split("\n").sort()).toEqual(["src/index.ts", "src/index.ts"]);
  expect((await git(contract.context.repoPath, "rev-parse", `${ref}^`)).trim()).toBe((await git(contract.context.repoPath, "rev-parse", "HEAD")).trim());
});
it("I5: a worktree whose worker died after the agent committed is recorded on the commit the attempt started from", async () => {
  const repo = await createRepo(), runDir = await mkdtemp(join(tmpdir(), "ccloop-fold-")), tree = join(runDir, "worktrees", "attempt-1");
  await git(repo, "worktree", "add", "--detach", tree);
  const start = await markStart(tree);
  await put(tree, ".env"); await agentCommits(tree);
  await foldAgentCommits(tree);
  expect((await git(tree, "rev-parse", "HEAD")).trim()).toBe(start);
  expect((await git(tree, "status", "--porcelain")).trim()).toBe("A  .env");
  expect(await git(repo, "for-each-ref", "refs/worktree")).toBe("");
});
it("I5: a commit the agent made is part of the observed change", async () => {
  const got = await run({ execute: async (c) => {
    await put(c.worktreePath, "docs/committed.md");
    await agentCommits(c.worktreePath);
    await put(c.worktreePath, "src/index.ts");
    return answer();
  } });
  expect(got.execution!.changedFiles).toEqual(["docs/committed.md", "src/index.ts"]);
  expect(got.state.stopReason).toBe("allowlist miss: docs/committed.md");
});

describe("I6-I8 and the observation itself", () => {
  const world = async () => { const repo = await createRepo(); return { repo, head: (await git(repo, "rev-parse", "HEAD")).trim() }; };

  it("cuts a long patch at a line and says so, with every path listed", async () => {
    const { repo, head } = await world();
    await put(repo, "a.txt", `${"y".repeat(99)}\n`.repeat(1000));
    await put(repo, "z.txt");
    const seen = (await observeWorktree(repo, head))!;
    expect(seen.changedPaths).toEqual(["a.txt", "z.txt"]);
    const patch = await readPatch(repo, head, seen.tree);
    expect(Buffer.byteLength(patch)).toBeLessThan(PATCH_LIMIT_BYTES + 200);
    expect(patch.split("\n").at(-2)).toBe(`[ccloop: the patch is longer than ${PATCH_LIMIT_BYTES} bytes and is cut here; changedFiles is complete]`);
    expect(patch.split("\n").at(-3)).toBe(`+${"y".repeat(99)}`);
  });

  it("lists a rename as both paths and a name with a quote as it is", async () => {
    const { repo, head } = await world();
    await git(repo, "mv", "src/index.ts", "src/moved.ts"); await put(repo, 'a "q".txt');
    expect((await observeWorktree(repo, head))!.changedPaths).toEqual(['a "q".txt', "src/index.ts", "src/moved.ts"]);
  });

  it("leaves the index as it was, and ignored files out", async () => {
    const { repo, head } = await world();
    await put(repo, ".gitignore", "build/\n"); await put(repo, "build/out.js"); await put(repo, "new.txt");
    const before = await readFile(join(repo, ".git", "index"));
    expect((await observeWorktree(repo, head))!.changedPaths).toEqual([".gitignore", "new.txt"]);
    expect((await readFile(join(repo, ".git", "index"))).equals(before)).toBe(true);
  });

  // Git takes an entry as unchanged by size and time, unless the entry is not older than the index. A copied index is younger.
  it("sees an edit of the same size made in the second of the checkout", async () => {
    const { repo, head } = await world();
    const file = join(repo, "src", "index.ts"), index = join(repo, ".git", "index");
    const second = Math.floor((await stat(file)).mtimeMs / 1000);
    await utimes(file, second, second);
    await git(repo, "update-index", "--refresh");
    await writeFile(file, "export const value = 2;\n");
    await utimes(file, second, second);
    await utimes(index, second, second);
    expect((await observeWorktree(repo, head))!.changedPaths).toEqual(["src/index.ts"]);
  });
});

it("I9: a worktree git cannot read waits for a person, with the call's tokens booked and no empty list stored", async () => {
  const got = await run({ execute: async (c) => { await put(c.worktreePath, "src/index.ts"); await rm(join(c.worktreePath, ".git")); return answer({ tokenUsage: 40 }); } }, (c) => { c.executionPolicy.tokenBudget = 1000; });
  expect(got.state).toMatchObject({ status: "blocked_waiting_human", stopReason: "diff unobservable" });
  expect(got.state.budgetSnapshot.tokenBudgetRemaining).toBe(960);
  expect(got.seen.verified).toBeUndefined();
  expect(got.execution).toBeNull();
});

it("I9: the same when the handoff deadline stopped the call: the boundary, with the tokens booked", async () => {
  const contract = createContract(await createRepo(), ["true"], 1000);
  const runDir = await mkdtemp(join(tmpdir(), "ccloop-observed-")), stop = new AbortController();
  const state = await runLoop(contract, runDir, {
    plan: async () => ({ summary: "s", primaryTargetPaths: [] }),
    execute: async (c) => { await rm(join(c.worktreePath, ".git")); stop.abort(); return answer({ tokenUsage: 40 }); },
    verify: async () => { throw new Error("verify should not run"); },
  }, { phaseSignal: stop.signal });
  expect(state.status).toBe("executing");
  expect(await readFile(join(runDir, "events.jsonl"), "utf8")).toContain("handoff_interrupted");
  expect(await readFile(join(runDir, "attempts", "1", "execution.json"), "utf8").catch(() => null)).toBeNull();
  expect(state.budgetSnapshot.tokenBudgetRemaining).toBe(960);
});
