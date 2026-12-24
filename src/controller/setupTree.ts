/**
 * What setup commands may not leave behind (Orca spec docs/superpowers/specs/2026-12-24-checks-decide-design.md §3 S2):
 * the worktree is recorded before the first command, and anything Git can see that differs afterwards is put back. Used by
 * ccloop's own setup and, through `ccloop/setup-tree`, wherever Orca runs a task's setup before its checks.
 *
 * The tree is written through an index of its own (`git add -A`, `write-tree`), so untracked files are held as Git blobs
 * and a predecessor's uncommitted work survives byte for byte. Ignored files are neither recorded nor touched.
 */
import { spawn } from "node:child_process";
import { copyFile, lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface SetupTree {
  head: string;
  tree: string;
  /** `git ls-files --stage -z`: the index's entries. Its bytes also hold a stat cache Git rewrites on a read. */
  entries: string;
  index: Buffer | null;
}

/** What restoreSetupTree answers when only the index differed. */
export const SETUP_INDEX_ONLY = "(index)";

const QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "advice.addEmbeddedRepo=false"];

function git(root: string, args: readonly string[], options: { index?: string; input?: string } = {}): Promise<string> {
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

const headOf = async (root: string): Promise<string> => `${(await git(root, ["rev-parse", "HEAD"])).trim()} ${(await git(root, ["rev-parse", "--symbolic-full-name", "HEAD"])).trim()}`;
const indexPathOf = async (root: string): Promise<string> => resolve(root, (await git(root, ["rev-parse", "--git-path", "index"])).trim());
const entriesOf = (root: string): Promise<string> => git(root, ["ls-files", "--stage", "-z"]);

async function withScratchIndex<T>(work: (index: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "ccloop-setup-tree-"));
  try { return await work(join(scratch, "index")); } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** The worktree as a Git tree: tracked and untracked files, no ignored ones. The real index is copied for its stat cache. */
function treeOf(root: string, indexPath: string): Promise<string> {
  return withScratchIndex(async (index) => {
    await copyFile(indexPath, index).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    await git(root, ["add", "-A"], { index });
    return (await git(root, ["write-tree"], { index })).trim();
  });
}

export async function recordSetupTree(root: string): Promise<SetupTree> {
  const indexPath = await indexPathOf(root);
  const index = await readFile(indexPath).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  return { head: await headOf(root), entries: await entriesOf(root), tree: await treeOf(root, indexPath), index };
}

interface Change { status: string; mode: string; path: string }
/** The paths that differ from `from` to `to`; `mode` is the one in `to`. */
async function changesBetween(root: string, from: string, to: string): Promise<Change[]> {
  const fields = (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to])).split("\0");
  const changes: Change[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , , status] = fields[at]!.split(" ");
    changes.push({ status: status!, mode: mode!, path: fields[at + 1]! });
  }
  return changes;
}

const isIgnoreFile = (path: string): boolean => path === ".gitignore" || path.endsWith("/.gitignore");
const GITLINK = "160000";

/** Files `before` does not have; never a directory, so a nested repository stays and is reported as a difference. */
async function removeAdded(root: string, changes: readonly Change[]): Promise<string[]> {
  const removed: string[] = [];
  for (const { status, mode, path } of changes) {
    if (status !== "A" || mode === GITLINK) continue;
    const target = join(root, path);
    if ((await lstat(target).catch(() => null))?.isDirectory() === true) continue;
    await rm(target, { force: true });
    removed.push(path);
  }
  return removed;
}

/**
 * Puts the worktree back to `before` and answers the paths it put back (sorted; empty when nothing Git can see changed).
 * The ignore files go first: which files are new can only be read under the rules `before` had. Throws
 * `setup-restore-failed: ...` when HEAD moved or the result still differs. No setup process may still be running.
 */
export async function restoreSetupTree(root: string, before: SetupTree): Promise<string[]> {
  const fail = (why: string): never => { throw new Error(`setup-restore-failed: ${why}`); };
  if (await headOf(root) !== before.head) fail("HEAD moved");
  const indexPath = await indexPathOf(root);
  await rm(`${indexPath}.lock`, { force: true });
  const putBack = new Set<string>();

  const first = await changesBetween(root, before.tree, await treeOf(root, indexPath));
  if (first.length > 0) {
    for (const path of await removeAdded(root, first.filter((change) => isIgnoreFile(change.path)))) putBack.add(path);
    const held = first.filter((change) => change.status !== "A").map((change) => change.path);
    if (held.length > 0) {
      await withScratchIndex(async (index) => {
        await git(root, ["read-tree", before.tree], { index });
        await git(root, ["checkout-index", "-f", "-z", "--stdin"], { index, input: held.map((path) => `${path}\0`).join("") });
      });
      for (const path of held) putBack.add(path);
    }
    for (const path of await removeAdded(root, await changesBetween(root, before.tree, await treeOf(root, indexPath)))) putBack.add(path);
  }
  if (await entriesOf(root) !== before.entries) {
    if (before.index === null) await rm(indexPath, { force: true });
    else {
      await writeFile(`${indexPath}.ccloop-restore`, before.index, { mode: 0o600 });
      await rename(`${indexPath}.ccloop-restore`, indexPath);
    }
    if (putBack.size === 0) putBack.add(SETUP_INDEX_ONLY);
  }
  if (putBack.size === 0 && first.length === 0) return [];

  const left = await changesBetween(root, before.tree, await treeOf(root, indexPath));
  if (left.length > 0) fail(`still changed: ${left.slice(0, 20).map((change) => change.path).join(", ")}`);
  return [...putBack].sort();
}
