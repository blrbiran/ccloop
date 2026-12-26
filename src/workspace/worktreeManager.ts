import { foldAgentCommits } from "./worktreeTree.js";
import { execFile } from "node:child_process";
import { access, lstat, mkdir, readFile, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { codexSkillsPendingPath } from "../runtime/codex/codexSkills.js";

const execFileAsync = promisify(execFile);

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function createAttemptWorkspace(repoPath: string, runDir: string, attempt: number, startPoint?: string): Promise<{ worktreePath: string }> {
  const worktreePath = join(runDir, "worktrees", `attempt-${attempt}`);
  await mkdir(join(runDir, "worktrees"), { recursive: true });

  if (await pathExists(worktreePath)) {
    throw new Error(`attempt workspace path already exists: ${worktreePath}`);
  }

  await execFileAsync("git", ["worktree", "add", "--detach", worktreePath, ...(startPoint === undefined ? [] : [startPoint])], { cwd: repoPath });
  return { worktreePath };
}

/**
 * Author and committer are passed per-invocation instead of read from the
 * environment: the repositories this runs against are frequently throwaway
 * clones or CI checkouts with no user.email set, where `git commit` fails
 * outright. Depending on ambient config would make publishing break in
 * exactly the setups it exists to serve.
 *
 * Hooks are off for the same reason: the attempt commit is ccloop's own bookkeeping, and the target repository's
 * hooks (shared by every worktree through the main .git/hooks) would otherwise run, slow or refuse it
 * (savedResultRecovery.ts and executionFormatFailure.ts already pass the same flag).
 */
export const ATTEMPT_IDENTITY = ["-c", "user.name=ccloop", "-c", "user.email=ccloop@invalid", "-c", "core.hooksPath=/dev/null"];

/** Subject length limit for an attempt commit (git's conventional 72 columns, counted in code points). */
export const ATTEMPT_SUBJECT_MAX = 72;

/**
 * Orca tester issue #277: attempt commits end up in the target repository's history, so the subject describes the work --
 * the run's goal (loop-contract.json objective.goal) on one line, at most 72 characters -- and the ref moves to an
 * `Attempt-Ref:` trailer in the body. A run without a readable goal keeps the subject it always had. Nothing in ccloop or
 * Orca reads these messages back (publication is checked by ref, sha, tree and parent).
 */
export function attemptCommitMessageArgs(ref: string, goal: string | null): string[] {
  const line = (goal ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(line);
  const subject = line === "" ? `ccloop attempt: ${ref}`
    : chars.length <= ATTEMPT_SUBJECT_MAX ? line : `${chars.slice(0, ATTEMPT_SUBJECT_MAX - 3).join("").trimEnd()}...`;
  return ["-m", subject, "-m", `Attempt-Ref: ${ref}`];
}

/** The run's goal from <runDir>/loop-contract.json, or null when it cannot be read (the message then falls back). */
export async function runGoal(runDir: string): Promise<string | null> {
  try {
    const goal = (JSON.parse(await readFile(join(runDir, "loop-contract.json"), "utf8")) as { objective?: { goal?: unknown } }).objective?.goal;
    return typeof goal === "string" ? goal : null;
  } catch { return null; }
}

export interface AttemptCommit {
  /** The commit the attempt produced. */
  sha: string;
  /** The commit the worktree was created at, i.e. sha's parent. */
  base: string;
  /** The ref that makes sha reachable after the worktree is gone. */
  ref: string;
}

/**
 * Derived from the worktree path alone, because that is the only handle every
 * cleanup call site already holds. createAttemptWorkspace builds the path as
 * <runDir>/worktrees/attempt-<n>, so the run id is the run directory's
 * basename and <n> is the leaf's suffix.
 */
export function attemptRefName(worktreePath: string): string {
  const leaf = basename(worktreePath);
  const match = /^attempt-(.+)$/.exec(leaf);
  if (match === null) {
    throw new Error(`not an attempt worktree path: ${worktreePath}`);
  }
  const runId = basename(dirname(dirname(worktreePath)));
  return `refs/ccloop/${runId}/attempts/${match[1]}`;
}

/**
 * Orca execution driver (2026-09-25), change C2. Every control run's run directory is
 * `<sourceDir>/run`, so attemptRefName above names every control run's attempt
 * `refs/ccloop/run/attempts/<n>`, and a later run in the same target repository overwrites an
 * earlier one's. The control worker registers its claim's run id for its run directory here, and
 * publishAttemptCommit then ALSO pins the attempt under that name. The shared, path-derived ref is
 * still published unchanged for every existing reader.
 */
const attemptRefNamespaces = new Map<string, string>();

export function registerAttemptRefNamespace(runDir: string, namespace: string): void {
  attemptRefNamespaces.set(resolve(runDir), namespace);
}

export function namespacedAttemptRefName(worktreePath: string, namespace: string): string {
  const match = /^attempt-(.+)$/.exec(basename(worktreePath));
  if (match === null) {
    throw new Error(`not an attempt worktree path: ${worktreePath}`);
  }
  return `refs/ccloop/${namespace}/attempts/${match[1]}`;
}

/**
 * Orca tester issue 158 (session 3cfc2e73): every ref publishAttemptCommit pins this attempt under -- the path-derived one,
 * then the claim's when its run directory registered one -- so a diagnostic can name them before the commit exists.
 */
export function attemptRefNames(worktreePath: string): string[] {
  const namespace = attemptRefNamespaces.get(resolve(dirname(dirname(worktreePath))));
  return [attemptRefName(worktreePath), ...(namespace === undefined ? [] : [namespacedAttemptRefName(worktreePath, namespace)])];
}

/**
 * Commits whatever the attempt left in its worktree and pins it with a ref.
 *
 * The worktree shares an object database with repoPath, so the commit object
 * is already in the right store the moment it is written; the ref is what
 * stops it from being unreachable once `git worktree remove` runs. That single
 * `update-ref` is the whole mechanism — everything else here is bookkeeping.
 *
 * Throws on any failure. Callers decide whether a failed publish is fatal;
 * this function does not swallow, because a silently unpublished attempt is
 * indistinguishable downstream from an attempt that changed nothing.
 */
export async function publishAttemptCommit(worktreePath: string): Promise<AttemptCommit> {
  // Durable across worker death/resume; inspect before staging any attempt bytes.
  try {
    await lstat(codexSkillsPendingPath(worktreePath));
    throw new Error("codex-skills-cleanup-failed:pending");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const ref = attemptRefName(worktreePath);
  await foldAgentCommits(worktreePath);

  const { stdout: baseOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  const base = baseOut.trim();

  await execFileAsync("git", ["add", "-A"], { cwd: worktreePath });
  await execFileAsync(
    "git",
    [...ATTEMPT_IDENTITY, "commit", "--allow-empty", ...attemptCommitMessageArgs(ref, await runGoal(dirname(dirname(worktreePath))))],
    { cwd: worktreePath },
  );

  const { stdout: shaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  const sha = shaOut.trim();

  await execFileAsync("git", ["update-ref", ref, sha], { cwd: worktreePath });

  const namespace = attemptRefNamespaces.get(resolve(dirname(dirname(worktreePath))));
  if (namespace !== undefined) {
    await execFileAsync("git", ["update-ref", namespacedAttemptRefName(worktreePath, namespace), sha], { cwd: worktreePath });
  }

  return { sha, base, ref };
}

export async function cleanupAttemptWorkspace(repoPath: string, worktreePath: string): Promise<void> {
  await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: repoPath });
}

/**
 * Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.2, review 7): an extra repository's attempt worktree lives at
 * <runDir>/dirs/attempt-<n>/<key>, outside worktrees/, so every reader of worktrees/ (resume's residual scan,
 * attemptRefName, the fresh-run guard, the result repository) stays as it is. It starts from that repository's HEAD.
 */
export function extraWorktreePath(runDir: string, attempt: number, key: string): string {
  return join(runDir, "dirs", `attempt-${attempt}`, key);
}

export async function createExtraWorktree(repoPath: string, runDir: string, attempt: number, key: string): Promise<{ worktreePath: string; startSha: string }> {
  const worktreePath = extraWorktreePath(runDir, attempt, key);
  await mkdir(dirname(worktreePath), { recursive: true });
  if (await pathExists(worktreePath)) {
    throw new Error(`attempt workspace path already exists: ${worktreePath}`);
  }
  await execFileAsync("git", ["worktree", "add", "--detach", worktreePath], { cwd: repoPath });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  return { worktreePath, startSha: stdout.trim() };
}

/**
 * Multi-repo runs (spec §11.2): commits an extra worktree and pins it in its own repository under the primary's ref names,
 * computed from the run directory and the attempt number (not from the path, which is not under worktrees/). Throws on
 * any failure, as publishAttemptCommit does.
 */
export async function publishExtraAttemptCommit(worktreePath: string, runDir: string, attempt: number): Promise<AttemptCommit> {
  const ref = `refs/ccloop/${basename(runDir)}/attempts/${attempt}`;
  const { stdout: baseOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  await execFileAsync("git", ["add", "-A"], { cwd: worktreePath });
  await execFileAsync("git", [...ATTEMPT_IDENTITY, "commit", "--allow-empty", ...attemptCommitMessageArgs(ref, await runGoal(runDir))], { cwd: worktreePath });
  const { stdout: shaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  const sha = shaOut.trim();
  await execFileAsync("git", ["update-ref", ref, sha], { cwd: worktreePath });
  const namespace = attemptRefNamespaces.get(resolve(runDir));
  if (namespace !== undefined) {
    await execFileAsync("git", ["update-ref", `refs/ccloop/${namespace}/attempts/${attempt}`, sha], { cwd: worktreePath });
  }
  return { sha, base: baseOut.trim(), ref };
}

/** Multi-repo runs (spec §11.2, round 2 N4): removes <runDir>/dirs/attempt-<n>, then <runDir>/dirs, each only when empty. */
export async function removeEmptyExtraDirs(runDir: string, attempt: number): Promise<void> {
  for (const path of [join(runDir, "dirs", `attempt-${attempt}`), join(runDir, "dirs")]) {
    try {
      await rmdir(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      if (code === "ENOTEMPTY" || code === "EEXIST") return;
      throw error;
    }
  }
}
