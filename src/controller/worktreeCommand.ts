/**
 * The one way ccloop runs a shell command in a worktree: setup commands, required checks, a saved result's checks (spec
 * 2026-12-26-one-command-runner-design.md). `sh -c <command>` in its own process group, stdin closed, the inherited environment.
 *
 * The group is recorded (process.json, then the caller's hook) before the command may run, and outcome.json once it has ended, so
 * the reaping on resume and the stop proof can see it. Nothing in the group outlives the command, an abort, the time limit or the
 * controller itself.
 */
import { spawn } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readProcessStart } from "../ownership/ownerLiveness.js";

/** After a command's shell exits its group is killed, and the pipes get this long to drain: a process that left the group can hold them open. */
export const DRAIN_MS = 2_000;
/** A busy machine can make one `ps` miss its second; the group waits on its gate meanwhile. */
const IDENTITY_TRIES = 5;

/**
 * The gate opens only on an explicit newline (fix round 2 ruling): if the controller dies before registration the pipe closes
 * without one, and the command exits 125 instead of running unregistered. The controller then keeps its end open. The background
 * reader sees it close only when the controller is gone, and kills the group: a group whose leader has ended cannot be told from a
 * stranger's by the reaping, which would refuse it. It names the group by `$$`, never 0: a shell that was not made a group's leader
 * must not kill its caller's. The reader holds none of the command's output pipes. `exec` keeps the
 * registered pid and start time, and the command sees no fd 3.
 */
export const GATE_SCRIPT = 'read -r _ <&3 || exit 125; (read -r _ <&3; kill -9 -$$) >/dev/null 2>&1 & exec 3<&-; exec sh -c "$1"';

export type ProcessRegistration = { pid: number; pgid: number; startedAt: string; phase: string };
/** `drainCut`: the output was closed before its end, because something outside the group still held it. */
export type CommandEnd = ({ kind: "exit"; code: number | null; signal: NodeJS.Signals | null } | { kind: "timeout" }) & { drainCut: boolean };

export interface WorktreeCommandOptions {
  cwd: string;
  /** Holds process.json and outcome.json; one per run of a command. */
  processDir: string;
  phase: "setup" | "verify-check";
  signal?: AbortSignal;
  limitMs?: number;
  /** What it throws is rethrown as it is, after the group is killed: the caller decides what a refused registration means. */
  onProcessRegistered?: (registration: ProcessRegistration) => Promise<void>;
  onOutput: (stream: "stdout" | "stderr", chunk: Buffer) => void;
}

/** Rejects with an AbortError when `signal` aborts, with the hook's own error, or with why the command could not start. */
export async function runWorktreeCommand(command: string, options: WorktreeCommandOptions): Promise<CommandEnd> {
  const { signal, processDir } = options;
  if (signal?.aborted) throw abortError(signal.reason);
  const child = spawn("sh", ["-c", GATE_SCRIPT, "sh", command], { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe", "pipe"], detached: true });
  const gate = child.stdio[3] as import("node:stream").Writable;
  gate.on("error", () => undefined);
  child.stdout!.on("data", (chunk: Buffer) => options.onOutput("stdout", chunk));
  child.stderr!.on("data", (chunk: Buffer) => options.onOutput("stderr", chunk));
  // ESRCH: gone. EPERM: macOS answers it for a group whose members have all exited but are not reaped yet.
  const killGroup = (): void => {
    try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { /* nothing left to signal */ }
  };
  // Human ruling 2026-11-05: the verdict is taken at the shell's exit; the drain only collects output, so the limit is ignored
  // from then on. What the command left in its group is killed at that point; what it already wrote is still read.
  let exited = false;
  let drainCut = false;
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    let drain: NodeJS.Timeout | undefined;
    child.once("error", (error) => { clearTimeout(drain); reject(error); });
    child.once("exit", () => {
      exited = true;
      killGroup();
      gate.destroy();
      drain = setTimeout(() => { drainCut = true; child.stdout!.destroy(); child.stderr!.destroy(); }, DRAIN_MS);
    });
    child.once("close", (code, exitSignal) => { clearTimeout(drain); resolve({ code, signal: exitSignal }); });
  });
  void ended.catch(() => undefined);
  let timedOut = false;
  let aborted = false;
  const timer = options.limitMs === undefined ? undefined : setTimeout(() => { if (exited) return; timedOut = true; killGroup(); }, options.limitMs);
  const onAbort = (): void => { aborted = true; killGroup(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    let recorded = false;
    try {
      const startedAt = await startOf(child.pid!, () => exited || aborted || timedOut);
      // The abort's kill can land before the identity is read; it is then the abort, not a command that failed.
      if (aborted) throw abortError(signal?.reason);
      if (startedAt === null) throw new Error("command-process-identity-unavailable");
      const registration = { pid: child.pid!, pgid: child.pid!, startedAt, phase: options.phase };
      await writePrivateJson(processDir, "process.json", registration);
      recorded = true;
      if (aborted) throw abortError(signal?.reason);
      await options.onProcessRegistered?.(registration);
    } catch (error) {
      killGroup();
      const end = await ended.catch(() => null);
      if (recorded) await writePrivateJson(processDir, "outcome.json", { code: end?.code ?? null, signal: end?.signal ?? null, refused: true });
      throw error;
    }
    gate.write("\n");
    const end = await ended;
    await writePrivateJson(processDir, "outcome.json", { code: end.code, signal: end.signal, timedOut, aborted });
    if (aborted) throw abortError(signal?.reason);
    return timedOut ? { kind: "timeout", drainCut } : { kind: "exit", ...end, drainCut };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function startOf(pid: number, over: () => boolean): Promise<string | null> {
  for (let attempt = 0; attempt < IDENTITY_TRIES && !over(); attempt += 1) {
    const startedAt = await readProcessStart(pid);
    if (startedAt !== null) return startedAt;
  }
  return null;
}

/** Written whole or not at all (temporary file, then rename), mode 0600 in a 0700 directory. */
async function writePrivateJson(dir: string, name: string, value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `.${name}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, join(dir, name));
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** The loop recognises an abort by its name. */
function abortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("The operation was aborted", { cause: reason });
  error.name = "AbortError";
  return error;
}
