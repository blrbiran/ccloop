/**
 * One run of a required check (spec 2026-12-26-one-command-runner-design.md §2). Only the exit status decides whether it
 * passed: how much it printed never does.
 */
import { DRAIN_MS, isAbortError, runWorktreeCommand, type ProcessRegistration } from "./worktreeCommand.js";

/** Each stream is kept whole up to this; beyond it, its two ends: the first error is early, a runner's summary late. */
export const CHECK_OUTPUT_KEEP_BYTES = 10 * 1024 * 1024;
const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = CHECK_OUTPUT_KEEP_BYTES - HEAD_BYTES;

export type CheckRun = {
  /** "0", "1", "signal SIGTERM", or "error" when the command could not be started. */
  exit: string;
  stdout: string;
  stderr: string;
  /** Null for a pass, else how it failed, as the evidence says it: `exit=<n>`, `signal=<s>` or `error=<message>`. */
  failure: string | null;
  /** Part of the output is missing, so a failing test may be named in what was lost. */
  incomplete: boolean;
};

export interface CheckOptions {
  cwd: string;
  processDir: string;
  signal?: AbortSignal;
  onProcessRegistered?: (registration: ProcessRegistration) => Promise<void>;
}

/** An abort and a refused registration are thrown: they are the loop's to decide, never a failed check. */
export async function runCheck(command: string, options: CheckOptions): Promise<CheckRun> {
  const output = { stdout: new BothEnds(), stderr: new BothEnds() };
  const run = (exit: string, failure: string | null, drainCut = false): CheckRun => ({
    exit, failure,
    stdout: output.stdout.text(),
    stderr: `${output.stderr.text()}${drainCut ? `\n[ccloop: output cut ${DRAIN_MS} ms after the command ended; a process outside its group still held it]` : ""}`,
    incomplete: drainCut || output.stdout.omitted > 0 || output.stderr.omitted > 0,
  });
  let refused = false;
  const register = options.onProcessRegistered;
  try {
    const end = await runWorktreeCommand(command, {
      ...options, phase: "verify-check",
      onProcessRegistered: register && (async (registration) => {
        try { await register(registration); } catch (error) {
          refused = true;
          // Checks run before the phase calls any agent, so nothing was spent: usage is a measured zero, not unknown.
          throw error instanceof Error ? Object.assign(error, { neverStarted: true }) : error;
        }
      }),
      onOutput: (stream, chunk) => output[stream].add(chunk),
    });
    if (end.kind === "timeout") throw new Error("a check has no time limit of its own");
    if (end.code === 0) return run("0", null, end.drainCut);
    return end.code === null ? run(`signal ${end.signal}`, `signal=${end.signal}`, end.drainCut) : run(String(end.code), `exit=${end.code}`, end.drainCut);
  } catch (error) {
    if (refused || isAbortError(error)) throw error;
    return run("error", `error=${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A stream's first HEAD_BYTES and last TAIL_BYTES. Whole chunks are dropped from the tail's front, so adding is O(1) amortised. */
class BothEnds {
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private first = 0;
  private dropped = 0;

  /** The bytes left out of `text()`. */
  get omitted(): number { return this.dropped + Math.max(0, this.tailBytes - TAIL_BYTES); }

  add(chunk: Buffer): void {
    const early = chunk.subarray(0, HEAD_BYTES - this.headBytes);
    if (early.length > 0) { this.head.push(early); this.headBytes += early.length; }
    const late = chunk.subarray(early.length);
    if (late.length === 0) return;
    this.tail.push(late);
    this.tailBytes += late.length;
    while (this.tailBytes - this.tail[this.first]!.length >= TAIL_BYTES) {
      const gone = this.tail[this.first]!.length;
      this.first += 1;
      this.tailBytes -= gone;
      this.dropped += gone;
    }
    if (this.first > 1024 && this.first * 2 > this.tail.length) { this.tail = this.tail.slice(this.first); this.first = 0; }
  }

  text(): string {
    const head = Buffer.concat(this.head), kept = Buffer.concat(this.tail.slice(this.first));
    if (this.omitted === 0) return Buffer.concat([head, kept]).toString("utf8");
    return `${wholeCharacters(head)}\n[ccloop: ${this.omitted} bytes of output omitted here]\n${fromCharacter(kept.subarray(kept.length - TAIL_BYTES))}`;
  }
}

/** Without a code point cut at the end. */
function wholeCharacters(bytes: Buffer): string {
  let start = bytes.length - 1;
  while (start > 0 && bytes.length - start < 4 && (bytes[start]! & 0xc0) === 0x80) start -= 1;
  const lead = bytes[start] ?? 0;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return bytes.subarray(0, start + length > bytes.length ? start : bytes.length).toString("utf8");
}

/** Without a code point cut at the start. */
function fromCharacter(bytes: Buffer): string {
  let start = 0;
  while (start < 3 && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}
