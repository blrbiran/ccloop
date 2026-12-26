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
import { observeWorktree, PATCH_LIMIT_BYTES, readPatch } from "../../src/workspace/worktreeTree.js";
import { createContract, createRepo } from "./optionalFixture.js";
import { git, multiRepoWorld } from "./multiRepoFixture.js";

const approved: VerificationResult = { approved: true, rejectCategory: "", primaryTargetPaths: [], failingCommand: null, safeToRetry: false, evidence: [], pauseSignals: [], stopSignals: [] };
const answer = (extra: object = {}) => ({ commandOutputs: [], stdoutStderrLog: "", ...extra }) as ExecuteAnswer;
const partial = (failureMessage: string) => answer({ completionStatus: "partial", failureType: "error", failureMessage });
const put = async (root: string, path: string, text = "x\n") => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
type Phases = { execute: (context: AttemptContext) => Promise<ExecuteAnswer>; verify?: (context: AttemptContext) => Promise<void> };

async function run(phases: Phases, change: (contract: LoopContract) => void = () => {}, given?: LoopContract) {
  const contract = given ?? createContract(await createRepo(), ["true"]);
  contract.verification.verifierType = "agent";
  change(contract);
  const runDir = await mkdtemp(join(tmpdir(), "ccloop-observed-"));
  const seen: { verified?: ExecutionResult } = {};
  const adapter: RuntimeAdapter = {
    plan: async () => ({ summary: "s", primaryTargetPaths: [] }),
    execute: phases.execute,
    verify: async (context) => { seen.verified = structuredClone(context.execution!); await phases.verify?.(context); return { ...approved, tokenUsage: 3 }; },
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

it("I5: a commit the agent made is part of the observed change", async () => {
  const got = await run({ execute: async (c) => {
    await put(c.worktreePath, "docs/committed.md");
    await git(c.worktreePath, "add", "-A");
    await git(c.worktreePath, "-c", "user.name=a", "-c", "user.email=a@invalid", "commit", "-m", "agent");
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
