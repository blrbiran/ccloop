import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

/**
 * Orca #644 R9-1 (2026-12-09): a test file must not leave a live process behind. Measured that day: 34 ccloop workers
 * started by earlier test runs were still alive, up to six days later, each polling a removed `/private/tmp/results-task2-*`
 * source directory. Ported from Orca's tests/setup/leakedProcesses.ts.
 *
 * Every process a test file starts carries one of the file's roots somewhere in its argv (a source dir, a script), so the
 * roots name the file's leftovers: its scoped TMPDIR, and any root a fixture makes outside it and registers here (the
 * task-result fixture makes its roots under /private/tmp, not TMPDIR). This waits for them to go, then kills what is
 * left and names it.
 */
export interface LeakedProcess { pid: number; command: string }

const tracked = new Set<string>();

/** A root this test file made outside its scoped TMPDIR; a process still naming it when the file ends is a leak. */
export function trackTestRoot(root: string): void {
  tracked.add(root);
}

function under(roots: string[]): LeakedProcess[] {
  const names = new Set<string>();
  for (const root of roots) {
    names.add(root);
    try { names.add(realpathSync(root)); } catch { /* already gone */ }
  }
  let listing: string;
  try {
    listing = execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return []; // no ps (or not allowed): this guard has nothing to say
  }
  const found: LeakedProcess[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || pid === process.ppid) continue;
    const command = match[2]!;
    if (command.startsWith("ps ")) continue;
    // A root followed by a path separator or the end of a word, so /x/results-task2-ab never matches /x/results-task2-abc.
    for (const name of names) {
      const at = command.indexOf(name);
      if (at >= 0 && !/[A-Za-z0-9_-]/.test(command.charAt(at + name.length))) { found.push({ pid, command: command.slice(0, 300) }); break; }
    }
  }
  return found;
}

/** Waits up to `graceMs` for every process under `root` or a tracked root to exit, then SIGKILLs and returns the rest. */
export async function reapLeakedProcesses(root: string, graceMs = 3_000): Promise<LeakedProcess[]> {
  const roots = [root, ...tracked];
  const deadline = Date.now() + graceMs;
  let left = under(roots);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    left = under(roots);
  }
  for (const { pid } of left) {
    try { process.kill(pid, "SIGKILL"); } catch { /* exited meanwhile */ }
  }
  return left;
}
