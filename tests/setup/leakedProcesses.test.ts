import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reapLeakedProcesses, trackTestRoot } from "./leakedProcesses.js";

// Orca #644 R9-1: the per-file leak guard (scopeTmpdir.ts afterAll) names and kills a process still running under one of
// the file's roots. If it matched nothing, 34 workers polling removed roots would pass every gate unseen, as they did.
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const idle = (arg: string) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", arg], { stdio: "ignore" });

it("kills and names a process left under a tracked root, and only that one", async () => {
  const root = await realpath(await mkdtemp("/private/tmp/ccloop-leak-"));
  const leaked = idle(join(root, "source")), neighbour = idle(`${root}x/source`);
  try {
    trackTestRoot(root);
    const scoped = await realpath(await mkdtemp(join(tmpdir(), "scoped-")));
    const found = await reapLeakedProcesses(scoped, 200);
    expect(found.map((p) => p.pid)).toEqual([leaked.pid]);
    expect(found[0]!.command).toContain(join(root, "source"));
    for (let i = 0; i < 40 && alive(leaked.pid!); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(leaked.pid!)).toBe(false);
    expect(alive(neighbour.pid!)).toBe(true);
  } finally {
    leaked.kill("SIGKILL"); neighbour.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});
