import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { recordSetupTree, restoreSetupTree } from "../../src/controller/setupTree.js";

// Orca spec 2026-12-24-checks-decide §3 S2: setup may leave nothing Git can see, and what it leaves is put back rather than
// ending the task. Whoever works in the tree next must find exactly what was there before, a predecessor's uncommitted work
// and ignored files included.
const run = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function repo(): Promise<{ root: string; sh: (script: string) => Promise<string>; read: (path: string) => Promise<string> }> {
  const root = await mkdtemp(join(tmpdir(), "ccloop-setup-tree-"));
  dirs.push(root);
  const sh = async (script: string) => (await run("sh", ["-c", script], { cwd: root })).stdout;
  await sh("git init -q && git config user.email t@example.com && git config user.name T");
  await writeFile(join(root, ".gitignore"), "node_modules/\ncache.txt\n");
  await writeFile(join(root, "tracked.txt"), "base\n");
  await writeFile(join(root, "gone.txt"), "kept\n");
  await sh("git add . && git commit -qm init");
  return { root, sh, read: (path) => readFile(join(root, path), "utf8") };
}
const status = async (sh: (script: string) => Promise<string>) => sh("git status --porcelain=v1 -uall; git ls-files --stage");

describe("restoreSetupTree", () => {
  it("answers nothing when only ignored files were written", async () => {
    const { root, sh, read } = await repo();
    const before = await recordSetupTree(root);
    await sh("mkdir node_modules && echo dep > node_modules/x");
    expect(await restoreSetupTree(root, before)).toEqual([]);
    expect(await read("node_modules/x")).toBe("dep\n");
  });

  it("puts back an edit, a deletion, a mode, a new file and a staged change, over a predecessor's uncommitted work", async () => {
    const { root, sh, read } = await repo();
    await writeFile(join(root, "tracked.txt"), "predecessor\n");
    await writeFile(join(root, "notes.txt"), "predecessor notes\n");
    await sh("echo staged > staged.txt && git add staged.txt && echo then-edited > staged.txt");
    const was = await status(sh);
    const before = await recordSetupTree(root);
    await sh("echo setup > tracked.txt; rm gone.txt; chmod +x notes.txt; echo lock > package-lock.json; mkdir -p gen/deep; echo g > gen/deep/a.ts; git add -A");
    expect(await restoreSetupTree(root, before)).toEqual(["gen/deep/a.ts", "gone.txt", "notes.txt", "package-lock.json", "tracked.txt"]);
    expect(await status(sh)).toBe(was);
    expect([await read("tracked.txt"), await read("gone.txt"), await read("notes.txt"), await read("staged.txt")])
      .toEqual(["predecessor\n", "kept\n", "predecessor notes\n", "then-edited\n"]);
    expect((await stat(join(root, "notes.txt"))).mode & 0o100).toBe(0);
    expect(existsSync(join(root, "gen/deep/a.ts"))).toBe(false);
  });

  it("puts back a change that is only in the index", async () => {
    const { root, sh } = await repo();
    await writeFile(join(root, "tracked.txt"), "edited\n");
    const was = await status(sh);
    const before = await recordSetupTree(root);
    await sh("git add tracked.txt");
    expect(await restoreSetupTree(root, before)).toEqual(["(index)"]);
    expect(await status(sh)).toBe(was);
  });

  // The stat cache Git rewrites on a read is not a change.
  it("a refreshed index is not a change", async () => {
    const { root, sh } = await repo();
    const before = await recordSetupTree(root);
    await sh("touch tracked.txt && git status >/dev/null && git diff >/dev/null");
    expect(await restoreSetupTree(root, before)).toEqual([]);
  });

  it("an ignore rule setup removed does not cost the files it ignored", async () => {
    const { root, sh, read } = await repo();
    await writeFile(join(root, "cache.txt"), "mine\n");
    const before = await recordSetupTree(root);
    await sh("echo node_modules/ > .gitignore");
    expect(await restoreSetupTree(root, before)).toEqual([".gitignore"]);
    expect(await read("cache.txt")).toBe("mine\n");
  });

  it("an ignore rule setup added does not hide what it created", async () => {
    const { root, sh } = await repo();
    const before = await recordSetupTree(root);
    await sh("echo .venv >> .gitignore && mkdir .venv && echo v > .venv/cfg; mkdir sub && echo hidden > sub/.gitignore && echo h > sub/hidden");
    expect(await restoreSetupTree(root, before)).toEqual([".gitignore", ".venv/cfg", "sub/.gitignore", "sub/hidden"]);
    expect([".venv/cfg", "sub/hidden", "sub/.gitignore"].map((path) => existsSync(join(root, path)))).toEqual([false, false, false]);
  });

  // What `python -m venv` and several caches do: Git never sees such a directory, so it is a place setup may write.
  it("a directory that ignores itself stays", async () => {
    const { root, sh, read } = await repo();
    const before = await recordSetupTree(root);
    await sh("mkdir .venv && echo '*' > .venv/.gitignore && echo v > .venv/cfg");
    expect(await restoreSetupTree(root, before)).toEqual([]);
    expect(await read(".venv/cfg")).toBe("v\n");
  });

  it("a file that became a directory, and a link, are put back", async () => {
    const { root, sh, read } = await repo();
    await symlink("tracked.txt", join(root, "link"));
    const before = await recordSetupTree(root);
    await sh("rm tracked.txt link; mkdir tracked.txt; echo in > tracked.txt/in; echo file > link");
    await restoreSetupTree(root, before);
    expect(await read("tracked.txt")).toBe("base\n");
    expect((await sh("readlink link")).trim()).toBe("tracked.txt");
  });

  // A killed `git add` leaves index.lock, and every later git write of the agent would fail on it.
  it("a lock file left by a killed setup is removed", async () => {
    const { root, sh } = await repo();
    const before = await recordSetupTree(root);
    await writeFile(join(root, ".git/index.lock"), "");
    expect(await restoreSetupTree(root, before)).toEqual([]);
    await sh("echo x > n.txt && git add n.txt");
  });

  it("works in a linked worktree", async () => {
    const { root, sh } = await repo();
    const linked = `${root}-linked`;
    dirs.push(linked);
    await sh(`git worktree add -q --detach '${linked}'`);
    const before = await recordSetupTree(linked);
    await writeFile(join(linked, "tracked.txt"), "setup\n");
    await run("git", ["add", "-A"], { cwd: linked });
    expect(await restoreSetupTree(linked, before)).toEqual(["tracked.txt"]);
    expect((await run("git", ["status", "--porcelain"], { cwd: linked })).stdout).toBe("");
  });

  it("a commit is refused by name: the tree's base is not what it was", async () => {
    const { root, sh } = await repo();
    const before = await recordSetupTree(root);
    await sh("git commit -q --allow-empty -m setup");
    await expect(restoreSetupTree(root, before)).rejects.toThrow(/^setup-restore-failed: HEAD moved/);
  });

  it("a repository setup created inside the tree is refused by name", async () => {
    const { root, sh } = await repo();
    const before = await recordSetupTree(root);
    await sh("git init -q nested && cd nested && git config user.email t@example.com && git config user.name T && git commit -q --allow-empty -m n");
    await expect(restoreSetupTree(root, before)).rejects.toThrow(/^setup-restore-failed: .*nested/);
    expect(existsSync(join(root, "nested/.git"))).toBe(true);
  });
});
