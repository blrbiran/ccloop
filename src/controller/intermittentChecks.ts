/**
 * Intermittent required checks (Orca spec 2026-12-02-test-outcomes-across-runners-and-flaky-design.md §8.C, V1-c):
 * opted into by the contract's `verification.intermittentChecks: "rerun-v1"`; without it nothing here runs.
 *
 * A required check whose first run is red is re-run whole and unchanged, stopping at the first exit 0, at most
 * WHOLE_RERUNS times. Each re-run gets the same bound as the first run: ccloop has no per-check timeout, so every run of a
 * check is bounded by the verify phase's own deadline (its abort signal), and a re-run that deadline cuts ends the phase
 * as a check that hangs does today. The verdict is the shared module's `judgeObservations`, the rule Orca's gates apply:
 * a pass needs a green re-run, no failing test any run named in a file the change touched, no test support touched, and,
 * when a red run's tests could not be read, no test file touched at all.
 *
 * The change is read from git, never from the agent's reported changedFiles: `git diff --name-only <run base>` plus the
 * untracked files (verification runs before the attempt commit). The run base is the commit the run's first attempt
 * started from, persisted in the run directory, because a later attempt's workspace is opened afresh.
 */
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { judgeObservations, parseTestOutcomes, type JudgedClassification, type Observation } from "../testOutcomes/testOutcomes.js";

const execFileAsync = promisify(execFile);

export const WHOLE_RERUNS = 2;
/** The run's check base: written once, before the first agent phase of the run's first attempt, never replaced. */
export const CHECK_BASE_FILE = "intermittent-check-base.json";

/** One judged check in verify.json's `checkOutcomes`; written only for a check whose first run was red. */
export type CheckOutcomeV1 = {
  command: string;
  /** Run 0's exit, then each re-run's, as strings ("0", "1", "signal SIGTERM"). */
  exits: string[];
  verdict: "pass" | "fail";
  classification: JudgedClassification;
  /** Every failing test any red run named. */
  tests: Array<{ file: string; testPath: string[] }>;
  /** The named tests in files the change touched. */
  owned: Array<{ file: string; testPath: string[] }>;
  /** The test and support files the change touched, when they decided the verdict. */
  touchedTestFiles: string[];
};

export type CheckRun = { exit: string; stdout: string; stderr: string };

export type JudgedCheck = {
  passed: boolean;
  outcome: CheckOutcomeV1;
  /** The green re-run's output when the check passed. */
  green: CheckRun | null;
  /** One evidence line, null for a consistent red (today's evidence says it all). */
  line: string | null;
};

/** The persisted run base, written only when absent. */
export async function recordCheckBase(runDir: string, base: string): Promise<void> {
  try {
    await writeFile(join(runDir, CHECK_BASE_FILE), JSON.stringify({ base }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function readCheckBase(runDir: string): Promise<string | null> {
  try {
    const value = JSON.parse(await readFile(join(runDir, CHECK_BASE_FILE), "utf8")) as { base?: unknown };
    return typeof value.base === "string" && /^[0-9a-f]{40,64}$/.test(value.base) ? value.base : null;
  } catch {
    return null;
  }
}

/** The change's own paths: tracked differences from the run base and untracked files; null when git cannot say. */
export async function changedPathsSinceRunBase(runDir: string, worktreePath: string): Promise<string[] | null> {
  const base = await readCheckBase(runDir);
  if (base === null) return null;
  try {
    const git = async (args: string[]) => (await execFileAsync("/usr/bin/git", args, { cwd: worktreePath, maxBuffer: 64 * 1024 * 1024 })).stdout;
    const tracked = await git(["diff", "--name-only", "--no-renames", "-z", base, "--"]);
    const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"]);
    return [...new Set(`${tracked}${untracked}`.split("\0").filter((path) => path !== ""))].sort();
  } catch {
    return null;
  }
}

/** The exit of a failed `execFile`: its code, else its signal. */
export function exitOf(error: { code?: unknown; signal?: unknown } | undefined): string {
  if (error?.code !== undefined && error.code !== null) return String(error.code);
  if (typeof error?.signal === "string") return `signal ${error.signal}`;
  return "error";
}

const observe = (run: CheckRun, cwd: string): Observation => ({ exit: run.exit, timedOut: false, parse: parseTestOutcomes(`${run.stdout}\n${run.stderr}`, cwd) });
const named = (identity: { file: string; testPath: string[] }) => ({ file: identity.file, testPath: [...identity.testPath] });

/**
 * Judges a check whose first run was red. `rerun` runs the unchanged command once more (an abort propagates);
 * `changedPaths` is read only when a re-run was green.
 */
export async function judgeRedCheck(
  command: string,
  cwd: string,
  first: CheckRun,
  rerun: () => Promise<CheckRun>,
  changedPaths: () => Promise<string[] | null>,
): Promise<JudgedCheck> {
  const runs = [first];
  for (let index = 0; index < WHOLE_RERUNS && runs.at(-1)!.exit !== "0"; index += 1) runs.push(await rerun());
  const green = runs.find((run) => run.exit === "0") ?? null;
  const judgment = judgeObservations(runs.map((run) => observe(run, cwd)), green === null ? null : await changedPaths());
  const outcome: CheckOutcomeV1 = {
    command, exits: runs.map((run) => run.exit), verdict: judgment.verdict, classification: judgment.classification,
    tests: judgment.identities.map(named), owned: judgment.owned.map(named), touchedTestFiles: [...judgment.touchedTestFiles],
  };
  const files = (list: Array<{ file: string }>) => [...new Set(list.map((entry) => entry.file))].join(",");
  const line = judgment.classification === "consistent" ? null
    : [`intermittent check: ${judgment.classification} (${judgment.verdict})`, `command=${command}`, `exits=${outcome.exits.join(",")}`,
      ...(outcome.owned.length > 0 ? [`owned=${files(outcome.owned)}`] : []),
      ...(outcome.touchedTestFiles.length > 0 ? [`touched=${outcome.touchedTestFiles.join(",")}`] : [])].join(" | ");
  return { passed: judgment.verdict === "pass", outcome, green: judgment.verdict === "pass" ? green : null, line };
}
