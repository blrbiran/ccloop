import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_SCRIPT, runWorktreeCommand, type ProcessRegistration } from "../../src/controller/worktreeCommand.js";

// Spec 2026-12-26-one-command-runner-design.md. What setup already pins (its cap, its log, a cut drain) stays in setupCommands.test.ts.
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function root(): Promise<string> { const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-command-"))); dirs.push(dir); return dir; }

const present = (pgid: number): boolean => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
async function until(done: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) { if (done()) return true; await new Promise((resolve) => setTimeout(resolve, 20)); }
  return done();
}

describe("a command run in a worktree", () => {
  // Mutation: signal the shell only (process.kill(child.pid)) -> the child lives on, red.
  it("an abort ends everything the command started", async () => {
    const dir = await root();
    const abort = new AbortController();
    let pgid = 0;
    const run = runWorktreeCommand("(sleep 30; true) & touch up; wait", {
      cwd: dir, processDir: join(dir, "p"), phase: "verify-check", signal: abort.signal, onOutput: () => undefined,
      onProcessRegistered: async (registration) => { pgid = registration.pgid; },
    });
    expect(await until(() => existsSync(join(dir, "up")))).toBe(true);
    abort.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(await until(() => !present(pgid))).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "p", "outcome.json"), "utf8"))).toMatchObject({ aborted: true });
  });

  // Mutation: open the gate before the hook -> the command has run when the hook looks, red.
  it("runs only after its group is recorded and registered", async () => {
    const dir = await root();
    let seen: { ran: boolean; recorded: ProcessRegistration; registered: ProcessRegistration } | undefined;
    const end = await runWorktreeCommand("touch ran", {
      cwd: dir, processDir: join(dir, "p"), phase: "verify-check", onOutput: () => undefined,
      onProcessRegistered: async (registered) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        seen = { ran: existsSync(join(dir, "ran")), recorded: JSON.parse(await readFile(join(dir, "p", "process.json"), "utf8")), registered };
      },
    });
    expect(end).toEqual({ kind: "exit", code: 0, signal: null, drainCut: false });
    expect(seen).toMatchObject({ ran: false, registered: { phase: "verify-check" } });
    expect(seen!.recorded).toEqual(seen!.registered);
    expect(existsSync(join(dir, "ran"))).toBe(true);
  });

  // Mutation: drop the abort checks around the record -> the hook is called, red.
  it("registers nothing after an abort", async () => {
    const dir = await root();
    const abort = new AbortController();
    let registered = 0;
    const run = runWorktreeCommand("true", { cwd: dir, processDir: join(dir, "p"), phase: "verify-check", signal: abort.signal,
      onOutput: () => undefined, onProcessRegistered: async () => { registered += 1; } });
    abort.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(registered).toBe(0);
  });

  // The controller is played by a process that holds the gate and is killed. Mutation: the gate script without its background
  // reader -> both groups live on, red. The second command's shell has ended by then: a group with no leader, which the reaping
  // on resume refuses to touch.
  it.each([["still running", "touch up; exec sleep 30"], ["ended, a child left", "sleep 30 & touch up"]])("a group whose shell is %s ends with its controller", async (_name, command) => {
    const dir = await root();
    const script = join(dir, "controller.mjs");
    await writeFile(script, `import { spawn } from "node:child_process";
const child = spawn("sh", ["-c", ${JSON.stringify(GATE_SCRIPT)}, "sh", ${JSON.stringify(command)}], { cwd: ${JSON.stringify(dir)}, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true });
child.stdio[3].write("\\n");
process.stdout.write(String(child.pid));
setInterval(() => {}, 1000);`);
    const controller = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    const pgid = Number(await new Promise((resolve) => controller.stdout!.once("data", (chunk) => resolve(String(chunk)))));
    try {
      expect(await until(() => existsSync(join(dir, "up")))).toBe(true);
      expect(present(pgid)).toBe(true);
      controller.kill("SIGKILL");
      expect(await until(() => !present(pgid))).toBe(true);
    } finally {
      controller.kill("SIGKILL");
      try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ }
    }
  });
});
