import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeProcessGroup } from "../../src/ownership/probeProcessGroup.js";

const groups: number[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const pgid of groups.splice(0)) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ } }
});

async function liveGroup(): Promise<number> {
  const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
  groups.push(child.pid!);
  return child.pid!;
}
const raw = (pgid: number) => { try { process.kill(-pgid, 0); return "ok"; } catch (e) { return String((e as NodeJS.ErrnoException).code); } };
async function reapedGroup(): Promise<number> {
  const pgid = await liveGroup();
  process.kill(-pgid, "SIGKILL");
  for (let i = 0; i < 200 && raw(pgid) !== "ESRCH"; i++) await new Promise((r) => setTimeout(r, 10));
  expect(raw(pgid), "precondition: the group is reaped").toBe("ESRCH");
  return pgid;
}
// The kill() answer of the window this module exists for, for one group only; every other call is the real one.
function answerEperm(pgid: number): void {
  const real = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === -pgid && signal === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
    return real(pid, signal);
  }) as typeof process.kill);
}

describe("probeProcessGroup: EPERM is gone only when no member of the group is alive", () => {
  // The real window, no stub (darwin). A group whose members have all died but are not yet reaped answers EPERM; the
  // event loop is blocked so node cannot reap the leader. Treating that as alive made a stop proof, a saved-result capture
  // and the orphan reaper refuse a group that holds nothing.
  it.runIf(process.platform === "darwin")("a dead, unreaped group answering EPERM is gone", async () => {
    const pgid = await liveGroup();
    process.kill(-pgid, "SIGKILL");
    const until = Date.now() + 300;
    while (Date.now() < until) { /* block the loop: the leader stays a zombie */ }
    expect(raw(pgid), "precondition: the kernel answers EPERM for the dead, unreaped group").toBe("EPERM");
    expect(probeProcessGroup(pgid)).toBe("gone");
  });

  // EPERM also answers for a live member we may not signal: the pgid reused by another user's group, or a setuid program
  // the run started. Calling that gone would let a stop proof call a running run quiet, and let the reaper skip it.
  it("a group answering EPERM while ps lists a live member is not gone", async () => {
    const pgid = await liveGroup();
    answerEperm(pgid);
    const state = probeProcessGroup(pgid);
    expect(state).toMatchObject({ error: { code: "EPERM" } });
  });

  it("a group answering EPERM that ps lists no member of is gone", async () => {
    const pgid = await reapedGroup();
    answerEperm(pgid);
    expect(probeProcessGroup(pgid)).toBe("gone");
  });

  it("when ps cannot answer, the EPERM stands", async () => {
    const pgid = await reapedGroup();
    answerEperm(pgid);
    expect(probeProcessGroup(pgid, () => null)).toMatchObject({ error: { code: "EPERM" } });
  });

  it("ESRCH is gone and a live group is present", async () => {
    expect(probeProcessGroup(await reapedGroup())).toBe("gone");
    expect(probeProcessGroup(await liveGroup())).toBe("present");
  });
});

// Five copies of `kill(-pgid, 0)` treated EPERM as alive until each was routed here (Orca session c9926f89). A new copy
// would bring the bug back at that site; every group liveness probe in src goes through probeProcessGroup.
it("no group liveness probe in src bypasses probeProcessGroup", async () => {
  const offenders: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (path.endsWith(".ts") && !path.endsWith("probeProcessGroup.ts") && /kill\(\s*-[^,()]+,\s*0\s*\)/.test(await readFile(path, "utf8"))) offenders.push(path);
    }
  }
  await walk("src");
  expect(offenders).toEqual([]);
});
