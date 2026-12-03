import { execFileSync } from "node:child_process";

export type GroupProbe = "present" | "gone" | { error: NodeJS.ErrnoException };

/** Every member of the group, by `ps` state; null when ps could not answer. */
export function groupMemberStates(pgid: number): string[] | null {
  try {
    const stdout = execFileSync("/bin/ps", ["-A", "-o", "pgid=,stat="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      timeout: 1_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const states: string[] = [];
    for (const line of stdout.split("\n")) {
      const [group, stat] = line.trim().split(/\s+/);
      if (group === String(pgid) && stat !== undefined) states.push(stat);
    }
    return states;
  } catch {
    return null;
  }
}

/**
 * kill(-pgid, 0) for a process group this run spawned and registered. ESRCH: gone.
 * EPERM is two different answers. On macOS a group whose members have all died but are not yet reaped answers EPERM
 * (measured: SIGKILL a detached group, block the loop, kill(-pgid, 0) -> EPERM and ps shows only the leader in state Z;
 * once reaped -> ESRCH). A zombie holds nothing and runs nothing, so that group is gone. But EPERM also answers for a
 * live member we may not signal -- the pgid reused by another user's group, or a setuid program the run started -- and
 * that is not gone. So EPERM is gone only when ps lists no member of the group that is not a zombie; when ps cannot
 * answer, the EPERM stands as an error.
 */
export function probeProcessGroup(pgid: number, states: (pgid: number) => string[] | null = groupMemberStates): GroupProbe {
  try {
    process.kill(-pgid, 0);
    return "present";
  } catch (e) {
    const error = e as NodeJS.ErrnoException;
    if (error.code === "ESRCH") return "gone";
    if (error.code === "EPERM") {
      const members = states(pgid);
      if (members !== null && members.every((stat) => stat.startsWith("Z"))) return "gone";
    }
    return { error };
  }
}
