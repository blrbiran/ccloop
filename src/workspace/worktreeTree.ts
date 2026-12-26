/**
 * A worktree read as a Git tree, without writing to it: `git add -A` and `write-tree` through a copy of its index, which is
 * what publishing an attempt commits. Setup's record (src/controller/setupTree.ts) and the observation of what an attempt
 * changed (docs/superpowers/specs/2026-12-26-observed-execution-design.md §2.2) both read it.
 */
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "advice.addEmbeddedRepo=false"];

export function git(root: string, args: readonly string[], options: { index?: string; input?: string } = {}): Promise<string> {
  return new Promise((done, reject) => {
    const child = spawn("git", [...QUIET, ...args], {
      cwd: root, stdio: ["pipe", "pipe", "pipe"],
      env: options.index === undefined ? process.env : { ...process.env, GIT_INDEX_FILE: options.index },
    });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => undefined); // git may exit before it reads
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) done(Buffer.concat(out).toString("utf8"));
      else reject(new Error(`git ${args[0]} exit=${code}: ${Buffer.concat(err).toString("utf8").trim().slice(0, 300)}`));
    });
    child.stdin.end(options.input ?? "");
  });
}

export const indexPathOf = async (root: string): Promise<string> => resolve(root, (await git(root, ["rev-parse", "--git-path", "index"])).trim());

export async function withScratchIndex<T>(work: (index: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "ccloop-tree-"));
  try { return await work(join(scratch, "index")); } finally { await rm(scratch, { recursive: true, force: true }); }
}

/**
 * An index copied together with its time, to the whole second. Git reads a file again when its entry is not older than the
 * index; a copy with a later time loses that, and an edit of the same size in the second of the checkout is not seen.
 */
export async function copyIndex(from: string, to: string): Promise<void> {
  const seconds = Math.floor((await stat(from)).mtimeMs / 1000);
  await copyFile(from, to);
  await utimes(to, seconds, seconds);
}

/** The worktree as a Git tree: tracked and untracked files, no ignored ones. The real index is copied for its stat cache. */
export function treeOf(root: string, indexPath: string): Promise<string> {
  return withScratchIndex(async (index) => {
    await copyIndex(indexPath, index).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    await git(root, ["add", "-A"], { index });
    return (await git(root, ["write-tree"], { index })).trim();
  });
}

// Kept in the worktree's own git directory: no other worktree sees it, and it goes when the worktree goes.
const START_REF = "refs/worktree/ccloop-start";

/** Remembers the commit an attempt starts from; returns it. */
export async function markStart(root: string): Promise<string> {
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  await git(root, ["update-ref", START_REF, head]);
  return head;
}

/**
 * Commits an agent made become part of its uncommitted change: HEAD goes back to the attempt's start, detached, with the
 * index and the files as they are. So what is judged against the start is all that a commit on HEAD can publish, and a run
 * resumed from this worktree still starts where the attempt did. A branch the agent made is not moved.
 */
export async function foldAgentCommits(root: string): Promise<void> {
  const start = (await git(root, ["for-each-ref", "--format=%(objectname)", START_REF])).trim();
  if (start === "" || start === (await git(root, ["rev-parse", "HEAD"])).trim()) return;
  await git(root, ["update-ref", "--no-deref", "HEAD", start]);
}

export interface Change { status: string; mode: string; path: string }
/** The paths that differ from `from` to `to`; `mode` is the one in `to`. */
export async function changesBetween(root: string, from: string, to: string): Promise<Change[]> {
  const fields = (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to])).split("\0");
  const changes: Change[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , , status] = fields[at]!.split(" ");
    changes.push({ status: status!, mode: mode!, path: fields[at + 1]! });
  }
  return changes;
}

export interface WorktreeChanges { headMoved: boolean; changedPaths: string[]; tree: string }

/** What the worktree holds that `startHead` does not, the agent's own commits included; null when git cannot read it. */
export async function observeWorktree(root: string, startHead: string): Promise<WorktreeChanges | null> {
  try {
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    const tree = await treeOf(root, await indexPathOf(root));
    const changes = await changesBetween(root, startHead, tree);
    return { headMoved: head !== startHead, changedPaths: changes.map((change) => change.path).sort(), tree };
  } catch {
    return null;
  }
}

/** The patch is evidence for a reader; the attempt's commit is what is published. */
export const PATCH_LIMIT_BYTES = 32 * 1024;
const PATCH_ARGS = ["diff-tree", "-r", "-p", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

/** The text diff from `startHead` to `tree`, cut at a line when it is over the limit; "" when git cannot give one. */
export function readPatch(root: string, startHead: string, tree: string): Promise<string> {
  return new Promise((done) => {
    const child = spawn("git", [...QUIET, ...PATCH_ARGS, startHead, tree], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
    const out: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (bytes > PATCH_LIMIT_BYTES) return;
      out.push(chunk);
      bytes += chunk.length;
      if (bytes > PATCH_LIMIT_BYTES) child.kill();
    });
    child.once("error", () => done(""));
    child.once("close", (code) => {
      const patch = Buffer.concat(out);
      if (bytes <= PATCH_LIMIT_BYTES) return done(code === 0 ? patch.toString("utf8") : "");
      const end = patch.lastIndexOf(0x0a, PATCH_LIMIT_BYTES - 1) + 1;
      done(`${patch.subarray(0, end).toString("utf8")}[ccloop: the patch is longer than ${PATCH_LIMIT_BYTES} bytes and is cut here; changedFiles is complete]\n`);
    });
  });
}
