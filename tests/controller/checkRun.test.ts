import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHECK_OUTPUT_KEEP_BYTES, runCheck, type CheckRun } from "../../src/controller/checkRun.js";
import { judgeRedCheck } from "../../src/controller/intermittentChecks.js";

// Spec 2026-12-26-one-command-runner-design.md §2: only the exit status decides a check.
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function check(command: string, onProcessRegistered?: () => Promise<void>): Promise<CheckRun> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-check-")));
  dirs.push(dir);
  return runCheck(command, { cwd: dir, processDir: join(dir, "p"), onProcessRegistered });
}
const node = (source: string): string => `'${process.execPath}' -e '${source}'`;

describe("one run of a required check", () => {
  it.each([
    ["exit 0", { exit: "0", failure: null }],
    ["exit 3", { exit: "3", failure: "exit=3" }],
    ["kill -TERM $$", { exit: "signal SIGTERM", failure: "signal=SIGTERM" }],
  ])("%s", async (command, expected) => {
    expect(await check(command)).toEqual({ ...expected, stdout: "", stderr: "", incomplete: false });
  });

  it("a command that cannot start is a failed check that says why", async () => {
    const run = await runCheck("true", { cwd: join(tmpdir(), "ccloop-no-such-directory"), processDir: join(tmpdir(), "ccloop-no-such-directory", "p") });
    expect(run).toMatchObject({ exit: "error", failure: expect.stringMatching(/^error=.*ENOENT/) });
  });

  // Mutation: fail a run whose output is over the limit -> failure is not null, red. Three-byte characters, so both cuts fall
  // inside one unless they are moved to its edge.
  it("a check that prints more than is kept passes when it exits 0, and both ends are kept", async () => {
    const run = await check(node(`process.stdout.write("first\\n" + "中".repeat(4e6) + "\\nlast")`));
    expect(run).toMatchObject({ exit: "0", failure: null, incomplete: true });
    expect(run.stdout.startsWith("first\n中")).toBe(true);
    expect(run.stdout.endsWith("中\nlast")).toBe(true);
    expect(run.stdout).not.toContain("\ufffd");
    const omitted = Number(/\n\[ccloop: (\d+) bytes of output omitted here\]\n/.exec(run.stdout)![1]);
    expect(omitted).toBe(12_000_011 - CHECK_OUTPUT_KEEP_BYTES);
  });

  it("output of exactly the kept size is whole", async () => {
    const run = await check(node(`process.stdout.write("x".repeat(${CHECK_OUTPUT_KEEP_BYTES}))`));
    expect(run.incomplete).toBe(false);
    expect(run.stdout).toBe("x".repeat(CHECK_OUTPUT_KEEP_BYTES));
  });

  // Mutation: catch it as a failed run -> resolves, red.
  it("a refused registration is thrown, with nothing spent", async () => {
    const refusal = new Error("no longer ours");
    await expect(check("true", async () => { throw refusal; })).rejects.toBe(refusal);
    expect(refusal).toMatchObject({ neverStarted: true });
  });
});

// Mutation: ignore `incomplete` -> the run reads as complete, "intermittent" and a pass, red.
it("a red run whose output lost a part is judged as one whose tests could not be read", async () => {
  const red: CheckRun = { exit: "1", failure: "exit=1", stderr: "", incomplete: false,
    stdout: "TAP version 13\n# Subtest: other\nnot ok 1 - other\n  ---\n  location: '/w/tests/other.test.js:3:1'\n  failureType: 'testCodeFailure'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n" };
  const green: CheckRun = { exit: "0", failure: null, stdout: "", stderr: "", incomplete: false };
  const judge = (first: CheckRun) => judgeRedCheck("npm test", "/w", first, async () => green, async () => ["tests/mine.test.js"]);
  expect((await judge(red)).outcome).toMatchObject({ verdict: "pass", classification: "intermittent" });
  expect((await judge({ ...red, incomplete: true })).outcome).toMatchObject({ verdict: "fail", classification: "intermittent-unidentified-touched" });
});
