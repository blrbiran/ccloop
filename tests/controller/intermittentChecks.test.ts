// Intermittent required checks (Orca spec 2026-12-02-test-outcomes-across-runners-and-flaky-design.md §8.C, V1-c): with the
// contract's `verification.intermittentChecks: "rerun-v1"`, a red required check is re-run whole, and passes only when a
// re-run exits 0 and no failing test is in a file the change touched -- the change read from git, never from the agent's
// report. Without the field, nothing changes. Real `node --test` runs; a counter file outside the tree decides which run
// fails and counts how many times the check was spawned, so a flake here is a real one.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runLoop, runLoopFromState } from "../../src/controller/runLoop.js";
import { CHECK_BASE_FILE, recordCheckBase } from "../../src/controller/intermittentChecks.js";
import type { LoopContract } from "../../src/contract/schema.js";
import type { RuntimeAdapter, VerificationResult } from "../../src/runtime/types.js";
import { createContract } from "./optionalFixture.js";
import { savedRecoveryFixture } from "../control/savedRecoveryFixture.js";
import { verified } from "../control/taskResultFixture.js";

const exec = promisify(execFile);
const approve: VerificationResult = {
  approved: true, rejectCategory: "", primaryTargetPaths: [], failingCommand: null, safeToRetry: false,
  evidence: [], pauseSignals: [], stopSignals: [],
};

/** A node:test file failing on the runs `failOn` names (1-based), counted in `counter`, outside every tree. */
function flakyTest(counter: string, failOn: number[]): string {
  return [
    'import { test } from "node:test"; import assert from "node:assert/strict"; import { readFileSync, writeFileSync } from "node:fs";',
    `const file = ${JSON.stringify(counter)}; let n = 0; try { n = Number(readFileSync(file, "utf8")); } catch {} n += 1; writeFileSync(file, String(n));`,
    `test("sometimes", () => { assert.equal(${JSON.stringify(failOn)}.includes(n), false); });`,
  ].join("\n");
}

/** A repository whose base commit holds test/flaky.test.js (failing on `failOn`) and a module package.json. */
async function flakyRepo(failOn: number[]): Promise<{ repo: string; state: string; counter: string; base: string }> {
  const repo = await mkdtemp(join(tmpdir(), "ccloop-flaky-repo-")), state = await mkdtemp(join(tmpdir(), "ccloop-flaky-n-"));
  const counter = join(state, "flaky");
  const git = (...args: string[]) => exec("git", args, { cwd: repo });
  await git("init");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test User");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(repo, "test"), { recursive: true });
  await writeFile(join(repo, "package.json"), '{"type":"module"}\n');
  await writeFile(join(repo, "src", "index.js"), "export const value = 1;\n");
  await writeFile(join(repo, "test", "flaky.test.js"), flakyTest(counter, failOn));
  await git("add", ".");
  await git("commit", "-m", "init");
  return { repo, state, counter, base: (await git("rev-parse", "HEAD")).stdout.trim() };
}

// Each attempt writes `files` (path -> content); it reports `reported` as its changed files, whatever it wrote.
function adapterWriting(files: Record<string, string>, reported: string[], verify: () => VerificationResult = () => approve): RuntimeAdapter & { attempts: number[] } {
  const attempts: number[] = [];
  return {
    attempts,
    async plan() { return { summary: "write files", primaryTargetPaths: ["src/feature.js"] }; },
    async execute(context) {
      attempts.push(context.attempt);
      for (const [file, content] of Object.entries(files)) {
        await mkdir(dirname(join(context.worktreePath, file)), { recursive: true });
        await writeFile(join(context.worktreePath, file), content);
      }
      return { changedFiles: reported, diffPatch: "", commandOutputs: [], stdoutStderrLog: "" };
    },
    async verify() { return verify(); },
  };
}

function contractOf(repo: string, check: string, options: { field: boolean; maxAttempts?: number; agent?: boolean }): LoopContract {
  const contract = createContract(repo, [check]);
  contract.executionPolicy.maxAttempts = options.maxAttempts ?? 1;
  contract.executionPolicy.perAttemptTimeoutMs = 60_000;
  contract.executionPolicy.totalRuntimeBudgetMs = 120_000;
  contract.safetyPolicy.allowlistPaths = ["src/**", "test/**"];
  if (options.agent) contract.verification.verifierType = "agent";
  if (options.field) contract.verification.intermittentChecks = "rerun-v1";
  return contract;
}

const spawns = async (counter: string): Promise<number> => { try { return Number(await readFile(counter, "utf8")); } catch { return 0; } };
const readVerify = async (runDir: string, attempt = 1) => readFile(join(runDir, "attempts", String(attempt), "verify.json"), "utf8");
const nodeTest = `"${process.execPath}" --test --test-reporter=tap`;

describe("intermittent required checks (rerun-v1)", { timeout: 90_000 }, () => {
  it("without the field, a red check is spawned exactly once and verify.json is today's bytes, with no checkOutcomes key", async () => {
    const state = await mkdtemp(join(tmpdir(), "ccloop-flaky-n-")), counter = join(state, "spawns");
    const { repo } = await flakyRepo([]);
    const check = `printf x >> "${counter}"; echo red; exit 1`;
    const runDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    await runLoop(contractOf(repo, check, { field: false }), runDir, adapterWriting({ "src/feature.js": "x\n" }, ["src/feature.js"]));
    expect(await readFile(counter, "utf8")).toBe("x");
    // Today's record, byte for byte: the shape and order the writer has always produced for a red required check.
    expect(await readVerify(runDir)).toBe(JSON.stringify({
      approved: false, rejectCategory: "required-check-failed", primaryTargetPaths: ["src/feature.js"], failingCommand: check,
      safeToRetry: true, evidence: [`command output | required check failed: ${check} | stdout=red | exit=1`],
      pauseSignals: [], stopSignals: [], tokenUsage: 0,
    }, null, 2));
    await expect(readFile(join(runDir, CHECK_BASE_FILE))).rejects.toThrow();
  });

  it("with the field, a consistent red is spawned three times and stays today's rejection, recorded as consistent", async () => {
    const { repo, counter } = await flakyRepo([1, 2, 3]);
    const runDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    const state = await runLoop(contractOf(repo, nodeTest, { field: true }), runDir, adapterWriting({ "src/feature.js": "x\n" }, ["src/feature.js"]));
    expect(await spawns(counter)).toBe(3);
    const verify = JSON.parse(await readVerify(runDir)) as VerificationResult;
    expect(verify).toMatchObject({ approved: false, rejectCategory: "required-check-failed", safeToRetry: true, failingCommand: nodeTest });
    expect(verify.checkOutcomes).toEqual([{ command: nodeTest, exits: ["1", "1", "1"], verdict: "fail", classification: "consistent",
      tests: [{ file: "test/flaky.test.js", testPath: ["sometimes"] }], owned: [], touchedTestFiles: [] }]);
    expect(verify.evidence).toHaveLength(1);
    expect(state.attemptsUsed).toBe(1);
  });

  it("a flake in a test the change does not own passes on the re-run, in the same attempt", async () => {
    const { repo, counter, base } = await flakyRepo([1]);
    const runDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    const adapter = adapterWriting({ "src/feature.js": "x\n" }, ["src/feature.js"]);
    const state = await runLoop(contractOf(repo, nodeTest, { field: true, maxAttempts: 3 }), runDir, adapter);
    expect(state.status, state.stopReason ?? "").toBe("succeeded");
    expect(state.attemptsUsed).toBe(1);
    expect(adapter.attempts).toEqual([1]);
    expect(await spawns(counter)).toBe(2);
    const verify = JSON.parse(await readVerify(runDir)) as VerificationResult;
    expect(verify.approved).toBe(true);
    expect(verify.checkOutcomes).toEqual([{ command: nodeTest, exits: ["1", "0"], verdict: "pass", classification: "intermittent",
      tests: [{ file: "test/flaky.test.js", testPath: ["sometimes"] }], owned: [], touchedTestFiles: [] }]);
    expect(verify.evidence.at(-1)).toBe(`intermittent check: intermittent (pass) | command=${nodeTest} | exits=1,0`);
    // The run base the change was read against is the commit the run started from.
    expect(JSON.parse(await readFile(join(runDir, CHECK_BASE_FILE), "utf8"))).toEqual({ base });
  });

  it("a new, untracked intermittent test the agent did not report is the change's own: rejected as introduced", async () => {
    const { repo, state } = await flakyRepo([]);
    const runDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    // The agent writes a flaky test and reports only src/feature.js: ownership must come from git, untracked files included.
    const adapter = adapterWriting({ "src/feature.js": "x\n", "test/new.test.js": flakyTest(join(state, "new"), [1]) }, ["src/feature.js"]);
    const result = await runLoop(contractOf(repo, nodeTest, { field: true }), runDir, adapter);
    expect(result.status).not.toBe("succeeded");
    const verify = JSON.parse(await readVerify(runDir)) as VerificationResult;
    expect(verify).toMatchObject({ approved: false, rejectCategory: "required-check-failed", safeToRetry: true, failingCommand: nodeTest });
    expect(verify.checkOutcomes).toEqual([{ command: nodeTest, exits: ["1", "0"], verdict: "fail", classification: "intermittent-introduced",
      tests: [{ file: "test/new.test.js", testPath: ["sometimes"] }], owned: [{ file: "test/new.test.js", testPath: ["sometimes"] }],
      touchedTestFiles: ["test/new.test.js"] }]);
    expect(verify.evidence.at(-1)).toBe(`intermittent check: intermittent-introduced (fail) | command=${nodeTest} | exits=1,0 | owned=test/new.test.js | touched=test/new.test.js`);
  });

  it("an agent verifier's checkOutcomes never reaches verify.json; ccloop's own record does", async () => {
    const forged = [{ command: "forged", exits: ["0"], verdict: "pass", classification: "intermittent", tests: [], owned: [], touchedTestFiles: [] }];
    const lying = () => ({ ...approve, checkOutcomes: forged } as VerificationResult);

    const plain = await flakyRepo([]);
    const runDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    const state = await runLoop(contractOf(plain.repo, nodeTest, { field: false, agent: true }), runDir, adapterWriting({ "src/feature.js": "x\n" }, ["src/feature.js"], lying));
    expect(state.status).toBe("succeeded");
    expect(await readVerify(runDir)).not.toContain("checkOutcomes");

    const flaky = await flakyRepo([1]);
    const judgedDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    await runLoop(contractOf(flaky.repo, nodeTest, { field: true, agent: true }), judgedDir, adapterWriting({ "src/feature.js": "x\n" }, ["src/feature.js"], lying));
    expect((JSON.parse(await readVerify(judgedDir)) as VerificationResult).checkOutcomes).toMatchObject([{ command: nodeTest, exits: ["1", "0"] }]);
  });
});

describe("the run base", () => {
  it("is written once and never replaced", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "ccloop-run-"));
    await recordCheckBase(runDir, "a".repeat(40));
    await recordCheckBase(runDir, "b".repeat(40));
    expect(JSON.parse(await readFile(join(runDir, CHECK_BASE_FILE), "utf8"))).toEqual({ base: "a".repeat(40) });
  });
});

describe("saved-result recovery", () => {
  it("replays a durable completion whose verification carries ccloop's checkOutcomes", async () => {
    const f = await savedRecoveryFixture();
    try {
      const adapter = { plan: async () => { throw Error("plan replay"); }, execute: async () => { throw Error("execute replay"); }, verify: async () => ({ ...verified, tokenUsage: 7 }) };
      const state = await runLoop(f.input.work.contract, f.runDir, adapter, { savedResultRecovery: f.input, tokenPolicy: f.input.tokenPolicy });
      expect(state.status).toBe("succeeded");
      const completion = JSON.parse(await readFile(join(f.runDir, "saved-result-completion.json"), "utf8"));
      completion.verification.checkOutcomes = [{ command: "c", exits: ["1", "0"], verdict: "pass", classification: "intermittent", tests: [], owned: [], touchedTestFiles: [] }];
      const bytes = Buffer.from(JSON.stringify(completion));
      await writeFile(join(f.runDir, "saved-result-completion.json"), bytes, { mode: 0o600 });
      await writeFile(join(f.runDir, "saved-result-completion-hash.json"), JSON.stringify({ hash: createHash("sha256").update(bytes).digest("hex") }), { mode: 0o600 });
      const replay = await runLoopFromState(f.input.work.contract, f.runDir, { ...adapter, verify: async () => { throw Error("verifier replay"); } }, state, undefined, undefined, { savedResultRecovery: f.input, tokenPolicy: f.input.tokenPolicy });
      expect(replay).toEqual(state);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }, 30_000);
});
