/**
 * Task setup commands (Orca specs 2026-11-04-task-setup-and-check-retry §4.4 and 2026-12-24-checks-decide §3): a contract's
 * `context.setupCommands` run in the attempt worktree, in order, before the agent's first phase. Each runs like a required
 * check (`sh -c`, cwd the worktree, the inherited environment, the phase abort signal) but its output is streamed to a
 * capped file rather than buffered -- an install can print far more than a check's buffer -- and stdin is closed so a
 * command that waits for input ends instead of hanging the attempt.
 *
 * Setup only prepares; the checks decide. A command that fails is reported and the rest still run. Whatever Git can see of
 * what setup wrote is put back however setup ends (setupTree.ts), because it would become part of the agent's work.
 */
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readProcessStart } from "../ownership/ownerLiveness.js";
import { recordSetupTree, restoreSetupTree } from "./setupTree.js";

/** The controller's per-command limit (spec §4.4: at most 15 minutes), capped by the time left in the attempt. */
export const SETUP_COMMAND_TIMEOUT_MS = 900_000;
/** Each setup log keeps at most this many bytes of output (fix round 1 ruling); the rest is drained and dropped. */
export const SETUP_LOG_CAP_BYTES = 16_777_216;
export const SETUP_LOG_TRUNCATED_MARKER = `[ccloop: setup output truncated at ${SETUP_LOG_CAP_BYTES} bytes]`;
/** After a command's shell exits (on its own, at its limit or on an abort), its pipes get this long to drain before the
 * group is killed and the pipes are closed: a process that left the group (setsid) may hold them open indefinitely. */
export const SETUP_DRAIN_MS = 2_000;
/** Written to the log when the drain had to be cut, so a log that stops early says why (human ruling 2026-11-05). */
export const SETUP_DRAIN_CUT_MARKER = `[ccloop: setup output cut ${SETUP_DRAIN_MS} ms after the command ended; a process outside its group still held the output]`;

/** The gate opens only on an explicit newline (fix round 2 ruling): if the controller dies between spawn and registration
 * the pipe closes without one, and the command exits 125 instead of running unregistered. */
export const SETUP_GATE_SCRIPT = 'read -r _ <&3 || exit 125; exec 3<&-; exec sh -c "$1"';

/** The end of a failed command's output, for the agent. */
export const SETUP_TAIL_BYTES = 4096;

/** `how`: `exit=<n>`, `signal=<s>`, `timeout` (the command's own cap) or `error=<message>`. */
export interface SetupFailure { command: string; how: string; tail: string }

/**
 * `ok`: every command ran; `failed` names the ones that did not pass and `putBack` the paths Git could see. Not ok: the
 * attempt cannot go on -- `outOfTime`, a command ran out of the attempt's remaining time rather than its own 15-minute cap
 * (final-review M2 ruling), so the loop ends the run out of time, as for a phase; otherwise the worktree could not be
 * recorded or put back, and its base cannot be trusted.
 */
export type SetupOutcome = { ok: true; failed: SetupFailure[]; putBack: string[] } | { ok: false; detail: string; outOfTime?: true };

export type SetupProcessRegistration = { pid: number; pgid: number; startedAt: string; phase: string };
export interface SetupHooks {
  /** The worker records each command's group, so a crash leaves nothing a stop proof cannot see. A throw is rethrown
   * after the group is killed: the loop, not setup, decides what a refused registration means. */
  onProcessRegistered?: (registration: SetupProcessRegistration) => Promise<void>;
  /** The per-command cap; only tests shorten it from SETUP_COMMAND_TIMEOUT_MS. */
  commandTimeoutMs?: number;
}

type CommandEnd = { kind: "exit"; code: number | null; signal: NodeJS.Signals | null } | { kind: "timeout" };

/** Errors that are the controller's to handle (a refused registration), never a setup failure. */
const passThrough = new WeakSet<object>();
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

export async function runSetupCommands(
  commands: readonly string[],
  worktreePath: string,
  logDir: string,
  signal: AbortSignal | undefined,
  timeLeftMs: number,
  hooks: SetupHooks = {},
): Promise<SetupOutcome> {
  const deadline = Date.now() + timeLeftMs;
  let before: Awaited<ReturnType<typeof recordSetupTree>>;
  try {
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    before = await recordSetupTree(worktreePath);
  } catch (error) {
    return { ok: false, detail: `setup error=${messageOf(error)}` };
  }

  const failed: SetupFailure[] = [];
  let outOfTime: string | null = null;
  let thrown: { error: unknown } | null = null;
  const capMs = hooks.commandTimeoutMs ?? SETUP_COMMAND_TIMEOUT_MS;
  for (const [index, command] of commands.entries()) {
    const leftMs = Math.max(0, deadline - Date.now());
    let how: string | null;
    try {
      const end = await runOne(command, worktreePath, logDir, index + 1, signal, Math.min(capMs, leftMs), hooks);
      if (end.kind === "timeout" && leftMs < capMs) { outOfTime = `${command} timeout`; break; }
      how = end.kind === "timeout" ? "timeout" : end.code === 0 ? null : end.code === null ? `signal=${end.signal}` : `exit=${end.code}`;
    } catch (error) {
      if (isAbortError(error) || (typeof error === "object" && error !== null && passThrough.has(error))) { thrown = { error }; break; }
      // A command killed at the deadline before it could be registered is out of time too.
      if (Date.now() >= deadline) { outOfTime = `${command} timeout`; break; }
      // Fix round 1 ruling: any other error running a command (spawn, log) is still that command's failure, by name.
      how = `error=${messageOf(error)}`;
    }
    if (how !== null) failed.push({ command, how, tail: await logTail(join(logDir, `setup-${index + 1}.log`)) });
  }

  // However setup ended: a handoff delivers this tree, and the next attempt or a continuation starts from it.
  let putBack: string[];
  try {
    putBack = await restoreSetupTree(worktreePath, before);
  } catch (error) {
    return { ok: false, detail: messageOf(error) };
  }
  if (thrown !== null) throw thrown.error;
  return outOfTime === null ? { ok: true, failed, putBack } : { ok: false, detail: outOfTime, outOfTime: true };
}

/** The last SETUP_TAIL_BYTES of a command's log, trimmed and cut on a code point; empty when there is none. */
async function logTail(path: string): Promise<string> {
  try {
    const log = await open(path, "r");
    try {
      const { size } = await log.stat();
      const bytes = Buffer.alloc(Math.min(size, SETUP_TAIL_BYTES));
      await log.read(bytes, 0, bytes.length, size - bytes.length);
      let start = 0;
      if (size > bytes.length) while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
      return bytes.subarray(start).toString("utf8").trim();
    } finally { await log.close(); }
  } catch { return ""; }
}

async function runOne(command: string, cwd: string, logDir: string, index: number, signal: AbortSignal | undefined, limitMs: number, hooks: SetupHooks): Promise<CommandEnd> {
  signal?.throwIfAborted();
  const log = await open(join(logDir, `setup-${index}.log`), "w", 0o600);
  // Final-review M4: like a saved-result check's, the group is recorded in process.json before the command runs and
  // outcome.json once it has ended, so resume's reaping (which walks the run directory for a process.json without an
  // outcome.json) finds and kills a setup group a controller crash left behind.
  const processDir = join(logDir, `setup-${index}`);
  try {
    // Its own process group, so the time limit and an abort take down whatever the command started, not only `sh`. The
    // command waits on a gate (fd 3) until its group is registered, so even a command that exits at once is registered
    // alive; `exec` keeps the registered pid and start time, and the command itself sees stdin closed and no fd 3.
    const child = spawn("sh", ["-c", SETUP_GATE_SCRIPT, "sh", command],
      { cwd, stdio: ["ignore", "pipe", "pipe", "pipe"], detached: true });
    const gate = child.stdio[3] as import("node:stream").Writable;
    gate.on("error", () => undefined);
    // Streamed as it arrives, stdout and stderr interleaved; past the cap the pipes are still drained, so the command
    // never blocks on a full pipe.
    let written = 0;
    let dropped = false;
    const sink = (chunk: Buffer): void => {
      const kept = chunk.subarray(0, Math.max(0, SETUP_LOG_CAP_BYTES - written));
      if (kept.length > 0) { writeSync(log.fd, kept); written += kept.length; }
      if (kept.length < chunk.length) dropped = true;
    };
    child.stdout!.on("data", sink);
    child.stderr!.on("data", sink);
    const killGroup = (): void => {
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    // Final-review M7: the end is the shell's exit plus a bounded drain, not the pipes' close -- a process that escaped
    // the group can hold them open past any kill. Final-review I1: the group is killed once the command has ended, so
    // nothing it started in the background outlives setup.
    // Human ruling 2026-11-05: the verdict is taken at the shell's exit; the drain only collects output, so the limit
    // timer is ignored once the shell has exited, and a drain that had to be cut is marked in the log.
    let exited = false;
    let drainCut = false;
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      let drain: NodeJS.Timeout | undefined;
      child.once("error", (error) => { clearTimeout(drain); reject(error); });
      child.once("exit", () => {
        exited = true;
        drain = setTimeout(() => { drainCut = true; killGroup(); child.stdout!.destroy(); child.stderr!.destroy(); gate.destroy(); }, SETUP_DRAIN_MS);
      });
      child.once("close", (code, exitSignal) => { clearTimeout(drain); resolve({ code, signal: exitSignal }); });
    }).finally(killGroup);
    void ended.catch(() => undefined);
    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => { if (exited) return; timedOut = true; killGroup(); }, limitMs);
    const onAbort = (): void => { aborted = true; killGroup(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    // An abort that landed between the check above and the listener would otherwise be missed.
    if (signal?.aborted) onAbort();
    let recorded = false;
    try {
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      try {
        const startedAt = await readProcessStart(child.pid!);
        if (!startedAt) throw new Error("setup-process-identity-unavailable");
        const registration = { pid: child.pid!, pgid: child.pid!, startedAt, phase: "setup" };
        await writePrivateJson(processDir, "process.json", registration);
        recorded = true;
        if (hooks.onProcessRegistered !== undefined) {
          try {
            await hooks.onProcessRegistered(registration);
          } catch (error) {
            if (typeof error === "object" && error !== null) passThrough.add(error);
            throw error;
          }
        }
      } catch (error) {
        killGroup();
        const end = await ended.catch(() => null);
        if (recorded) await writePrivateJson(processDir, "outcome.json", { code: end?.code ?? null, signal: end?.signal ?? null, refused: true });
        // The abort's kill can land before the identity is read; it is then the handoff, not a failed command the attempt
        // would go on from. (The time limit's kill is told apart by the deadline in runSetupCommands.)
        if (!recorded && aborted) throw abortError(signal?.reason);
        throw error;
      }
      gate.end("\n");
      const end = await ended;
      await writePrivateJson(processDir, "outcome.json", { code: end.code, signal: end.signal, timedOut, aborted });
      if (aborted) throw abortError(signal?.reason);
      if (dropped) writeSync(log.fd, `\n${SETUP_LOG_TRUNCATED_MARKER}\n`);
      if (drainCut) writeSync(log.fd, `\n${SETUP_DRAIN_CUT_MARKER}\n`);
      return timedOut ? { kind: "timeout" } : { kind: "exit", ...end };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    await log.close();
  }
}

/** Written whole or not at all (temporary file, then rename), mode 0600 in a 0700 directory. */
async function writePrivateJson(dir: string, name: string, value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `.${name}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, join(dir, name));
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** The loop recognises an abort by `name === "AbortError"`, as for a required check's aborted exec. */
function abortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("The operation was aborted", { cause: reason });
  error.name = "AbortError";
  return error;
}
