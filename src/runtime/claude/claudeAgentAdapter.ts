import { execFile, spawn } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertContextOption, type MaterializedAgentConfigV1 } from "../../agents/types.js";
import { claudeDescriptor, claudeModelArgument } from "../../agents/claude.js";
import { observedTokensOf, SingleCallOutputInvalid, type AttemptContext, type AttemptPlan, type ExecutePhaseResult, type ExecutionResult, type RuntimeAdapter, type SingleCallRequest, type SingleCallResult, type VerificationResult } from "../types.js";
import type { ModelUsageV1 } from "../../control/usage.js";
import { boundedTaskResult } from "../taskResult.js";
import { dropUnreported } from "../reportedDecisions.js";
import { executeAnswerForm, executionFormatFieldDetail, executionFormatFields, normalizeExecutionFinal } from "../executionNormalizer.js";
import { buildExecutorPrompt, buildPlannerPrompt, buildVerifierPrompt } from "./prompts.js";
import type { ClaudePhaseRequest } from "./types.js";
import { causeDetail, classifyClaudeCall, isExecutableMissing, parseClaudeSignals, singleCallCauseOf, withExecuteAnswerCause, type CallClassification } from "../failureCause.js";
import { effectiveIdleTimeoutMs, IdleWatch, lineFeeder, type IdleSnapshotV1 } from "../idleWatch.js";
import { transcriptTruncatedAt as transcriptTruncatedAtOf } from "../streamLines.js";
import { phaseLimitMs, runWithTransientRetry, TRANSIENT_RETRY_DELAYS_MS, tryContext, type TryObservation } from "../transientRetry.js";
import { claudeToolRuleArgs, claudeToolRuleRows, type ToolRulesV1 } from "../toolRules.js";
import { contextUsagePath, prepareContextUsageDir } from "../contextUsage.js";

// Orca agent selection (2026-09-26), spec §4.7: the claude adapter that ccloop control can run. Its process
// handling follows runCodexPhase: the phase runner is the leader of its own process group (the claude CLI
// and anything that CLI starts without detaching stay in it), the group is registered BEFORE the prompt is
// written, and stopping signals the whole group. SubprocessClaudeAdapter stays as it was (spec §11).
// *** ERRATUM (consolidation step 1, 2026-10-01, Orca session be653b22, ruling R5) -- "SubprocessClaudeAdapter stays
// as it was (spec §11)" no longer holds: ccloop spec 2026-10-01-claude-adapter-consolidation-step1-design.md deletes it
// in this consolidation step (its task 2 lands the deletion), and this adapter now also returns the execute result the
// runner writes after a stop (abort or its own timeout), with the usage observed before the stop. ***
const LIMIT = 16 * 1024 * 1024;
const execFileAsync = promisify(execFile);

/** scripts/ is not copied by the build: from dist/src/runtime/claude/ the source tree is one level higher. */
export function claudeRunnerPath(): string {
  const up = fileURLToPath(new URL("../../../", import.meta.url));
  const root = basename(up) === "dist" ? dirname(up) : up;
  return join(root, "scripts", "claude-phase-runner.mjs");
}

/**
 * A phase stopped by the abort signal. Orca claude stream usage (2026-09-27), spec §3.2: the runner writes the usage
 * claude streamed before the stop (a lower bound: a message still open counts its opening snapshot) to the call's
 * evidence directory, and that total is carried here; no observation stays null, never 0.
 */
export class ClaudePhaseAborted extends Error {
  constructor(readonly evidenceDir: string, readonly observedTokens: number | null = null) {
    super(`claude-aborted: ${evidenceDir}`);
    this.name = "ClaudePhaseAborted";
  }
}

const OBSERVED_USAGE_FILE = "observed-usage.json";
/** Failure causes (ccloop spec 2026-10-21 §3 claude): what the runner saw of claude's typed errors and tool use, per call. */
const SIGNALS_FILE = "claude-signals.json";

/** Crash resume (2026-10-02), spec §3.2: the claude command never existed in this call, so nothing was spent. */
export class ClaudeNeverStartedError extends Error {
  readonly neverStarted = true;
  constructor(readonly spawnError: string, readonly evidenceDir: string) {
    super(`claude-never-started: ${spawnError} (${evidenceDir})`);
    this.name = "ClaudeNeverStartedError";
  }
}

/**
 * Consolidation step 1 (2026-10-01, ccloop spec 2026-10-01-claude-adapter-consolidation-step1-design.md §5.3): on execute
 * the group gets this long past the recovery window before SIGKILL, so the runner can stop claude, read git and print
 * its partial. Mirrored by Orca src/control/driverHandoff.ts (PARTIAL_FLUSH_MARGIN_MS), whose handoff grace waits it.
 */
export const PARTIAL_FLUSH_MARGIN_MS = 5_000;

/** A JSON object, or undefined for anything else (consolidation step 1, spec §5.1). */
const parseObject = (text: string): object | undefined => {
  try { const v: unknown = JSON.parse(text); return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined; } catch { return undefined; }
};

/**
 * The runner's accounting fields are outside the model's strict execute answer. `classifyAnswer` (Orca tester #347): a
 * refusal of the answer of a call that completed carries its form -- always `json`, the structured object claude returned --
 * so its cause is `execution-shape`; an answer written after a stop keeps that stop's cause.
 */
async function decodeClaudeExecute(value: object, evidenceDir: string, classifyAnswer = false): Promise<ExecutionResult> {
  const { tokenUsage, usageEvidence, modelUsage, partialOrigin, ...answer } = value as Record<string, unknown>;
  const text = JSON.stringify(answer), normalized = normalizeExecutionFinal(text);
  if (normalized.status !== "available") {
    // Orca tester issue #274 (as codex's): the field the strict shape refused, in execution-format-issues.json, after the
    // evidence directory in the error, in decode-error.txt and as the failure cause's detail; the error code is unchanged.
    const fields = executionFormatFields(text), detail = executionFormatFieldDetail(fields);
    if (detail !== null) await writeFile(join(evidenceDir, "execution-format-issues.json"), JSON.stringify({ schema: "ccloop-execution-format-issues-v1", issues: fields }), { mode: 0o600 });
    await writeFile(join(evidenceDir, "decode-error.txt"), detail === null ? normalized.reason : `${normalized.reason}: ${detail}`, { mode: 0o600 });
    throw Object.assign(new Error(`claude-result-invalid: ${evidenceDir}${detail === null ? "" : `: ${detail}`}`), {
      observedTokens: typeof tokenUsage === "number" ? tokenUsage : null,
      ...(detail === null ? {} : { formatDetail: causeDetail(`${normalized.reason}: ${detail}`) }),
      ...(classifyAnswer ? { executeAnswer: executeAnswerForm(text, normalized.diagnostic) } : {}),
    });
  }
  return { ...normalized.execution, ...(partialOrigin === undefined ? {} : { partialOrigin }),
    ...(tokenUsage === undefined ? {} : { tokenUsage }), ...(usageEvidence === undefined ? {} : { usageEvidence }),
    ...(modelUsage === undefined ? {} : { modelUsage }) } as ExecutionResult;
}

/**
 * Orca tester #347: the claude phase runner's own error when claude exited 0 without the structured answer
 * (scripts/claude-phase-runner.mjs: `Claude CLI did not return structured_output`); with a clean worktree it is the last
 * thing the runner writes to stderr before exiting 1. ccloop's text, never the model's; a truncated stderr does not match.
 */
const RUNNER_ANSWER_MISSING = "Claude CLI did not return structured_output";
async function runnerAnswerMissing(evidenceDir: string): Promise<boolean> {
  try { return (await readFile(join(evidenceDir, "stderr.log"), "utf8")).trimEnd().endsWith(RUNNER_ANSWER_MISSING); } catch { return false; }
}

// Spec §3.2: the runner's dedicated answer when claude never existed in this call. Checked before every other reading of
// stdout, because the after-stop branch below returns any JSON object printed with exit 0 as the phase's result.
function neverStartedOf(outcome: Outcome): string | null {
  if (outcome.code !== 0 || outcome.signal !== null) return null;
  const written = parseObject(outcome.stdout) as { claudeNeverStarted?: unknown; spawnError?: unknown } | undefined;
  // Exactly the two keys: the success path prints claude's structured output merged with usageEvidence, never this shape.
  return written !== undefined && Object.keys(written).length === 2 && written.claudeNeverStarted === true && typeof written.spawnError === "string" ? written.spawnError : null;
}

function throwIfNeverStarted(outcome: Outcome): void {
  const spawnError = neverStartedOf(outcome);
  if (spawnError === null) return;
  if (outcome.reason === "aborted") throw Object.assign(new ClaudePhaseAborted(outcome.evidenceDir, null), { neverStarted: true as const });
  throw new ClaudeNeverStartedError(spawnError, outcome.evidenceDir);
}

/** The runner's observation, or null when there is none it can vouch for (missing, corrupt, foreign, not > 0). */
export async function readObservedTokens(path: string): Promise<number | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { schema?: unknown; total?: unknown };
    return parsed.schema === "ccloop-claude-observed-usage-v1" && Number.isSafeInteger(parsed.total) && (parsed.total as number) > 0 ? parsed.total as number : null;
  } catch { return null; }
}

type Outcome = {
  reason: "completed" | "aborted" | "timeout" | "stalled" | "spawn-error" | "exit-error" | "output-limit" | "io-error";
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  evidenceDir: string;
};

/** A required check left out of the allow rules, and why (recorded in the call's outcome.json). */
export type RequiredCheckNotAllowed = { command: string; reason: string };

/**
 * Orca session 3d229487 (2026-10-20), measured with real claude 2.1.301: under `--permission-mode acceptEdits` a -p call
 * denies any Bash command outside claude's read-only set, so a required check such as `node check-median.js` never ran
 * and the verifier rejected (required_check_not_run). Execute and verify allow exactly the contract's required checks,
 * one `Bash(<command>)` rule each. Read from the claude 2.1.304 binary (static): the --allowedTools splitter keeps spaces
 * and commas inside parentheses but tracks them as on/off, not depth; a rule's content is everything between its first
 * and last unescaped parenthesis with `\(`, `\)` and `\\` unescaped; "" or "*" as content is the whole Bash tool;
 * every `*` is a wildcard with no escape; separators (including newlines) split a command into subcommands that must each
 * match. A command any of that would change is left out -- never a wider rule -- and recorded.
 * *** ERRATUM (per-contract tool rules, 2026-10-22, Orca session b37f7ce9; static read of claude 2.1.306, measurement
 * /private/tmp/orca-b37f7ce9/measure-claude.md Q1) -- "every `*` is a wildcard with no escape" is stale for wildcard
 * rules: there `\*` is a literal star. A rule whose content has no unescaped `*` is an exact rule, which keeps the
 * backslash, so escaping cannot help an exact rule and refusing `*` and `\` here stays right. The prefix form tool rules
 * use is `Bash(<value> *)`, matched as `^value( .*)?$` only while that trailing ` *` is the rule's only `*`. ***
 */
export function requiredCheckAllowRules(requiredChecks: readonly string[]): { rules: string[]; notAllowed: RequiredCheckNotAllowed[] } {
  const rules: string[] = [], notAllowed: RequiredCheckNotAllowed[] = [];
  for (const command of requiredChecks) {
    const reason = command.trim() === "" ? "empty: Bash() would allow every command"
      : command.includes("*") ? "contains *, which claude reads as a wildcard and cannot escape"
      : /[()]/.test(command) ? "contains a parenthesis, which ends or opens the rule's content"
      : command.includes("\\") ? "contains a backslash, which claude unescapes inside a rule"
      : /[\u0000-\u001f\u007f]/.test(command) ? "contains a control character (a newline separates commands)"
      : command !== command.trim() ? "leading or trailing whitespace would not match the command as run"
      : null;
    if (reason !== null) notAllowed.push({ command, reason });
    else if (!rules.includes(`Bash(${command})`)) rules.push(`Bash(${command})`);
  }
  return { rules, notAllowed };
}

/**
 * The claude argv a skill plugin dir changes (Orca syncskill integration 2026-10-03, spec §10.7 and §4.4): the
 * installation's command loses --disable-slash-commands, and `--plugin-dir <dir>` is passed (after --model). One function
 * for the adapter and the tool-rules report (ccloop spec 2026-10-22 §3.4), so the report reads the argv claude runs.
 */
export function claudeSkillArgv(command: readonly string[], skillPluginDir: string | undefined): { command: string[]; pluginArgs: string[] } {
  return skillPluginDir === undefined ? { command: [...command], pluginArgs: [] }
    : { command: command.filter((arg) => arg !== "--disable-slash-commands"), pluginArgs: ["--plugin-dir", skillPluginDir] };
}

/** What one runner call needs from its caller: a phase's AttemptContext, or a single call's request (Orca single-call estimate). */
type ClaudeCall = {
  runDir: string;
  attempt: number;
  cwd: string;
  timeLimitMs: number;
  abortSignal?: AbortSignal;
  onProcessRegistered?: AttemptContext["onProcessRegistered"];
  /** Consolidation step 1 (spec §5.3): the SIGTERM-to-SIGKILL delay for this call; installation.killGraceMs when absent. */
  stopGraceMs?: number;
  /** The contract's required checks, for the phases expected to run them (execute, verify). */
  requiredChecks?: readonly string[];
  /** Per-contract tool rules (spec 2026-10-22 §4): the contract's toolRules, absent when it has none. */
  toolRules?: ToolRulesV1;
  /** Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.5): the extra worktrees, passed as --add-dir on every phase. */
  addDirs?: readonly string[];
  /** Live token threshold (issue #225): the runner's running observed total (fd 4 `{"observedTokens":n}`); phases only. */
  onObservedUsage?: AttemptContext["onObservedUsage"];
  /** Working time (Orca issue #262): the phase's idle ledger; phases only. */
  idleLedger?: AttemptContext["idleLedger"];
};

export class ClaudeAgentAdapter implements RuntimeAdapter {
  private readonly extraArgs: string[];
  /** The installation's command; with a skill plugin dir it loses --disable-slash-commands, which would hide the plugin's skills. */
  private readonly command: string[];
  /** The command and plugin arguments claude runs with, as the tool-rules analysis reads them (spec 2026-10-22 §3.4). */
  private readonly effectiveCommand: string[];

  // Orca syncskill integration (2026-10-03), spec §10.7 and §4.4: `skillPluginDir` adds `--plugin-dir <dir>` and removes
  // `--disable-slash-commands` from the installation command; without it nothing here changes.
  private readonly retryDelaysMs: readonly number[];

  constructor(private readonly config: MaterializedAgentConfigV1, options: { skillPluginDir?: string; retryDelaysMs?: readonly number[] } = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    // §12 I11 (P19): reuses T1's own validation and 1M-suffix spelling (src/agents/claude.ts) rather than
    // re-deriving them here, so there is exactly one place that knows claude's context options and exactly
    // one place that spells the [1m] suffix. Kept here too (not only in the descriptor's validateSelection)
    // so a directly constructed adapter still fails closed on an unexpressable context window (spec W2-9).
    assertContextOption(claudeDescriptor.contextOptions, config.selection);
    const skillArgv = claudeSkillArgv(config.installation.command, options.skillPluginDir);
    this.extraArgs = ["--model", claudeModelArgument(config.selection), ...skillArgv.pluginArgs];
    this.command = skillArgv.command;
    this.effectiveCommand = [...skillArgv.command, ...skillArgv.pluginArgs];
  }

  private async run(request: ClaudePhaseRequest, call: ClaudeCall): Promise<Outcome> {
    const installation = this.config.installation;
    const phase = request.phase;
    const root = join(call.runDir, "claude", String(call.attempt), phase);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const evidenceDir = await mkdtemp(join(root, "call-"));
    const save = async (name: string, data: string) => writeFile(join(evidenceDir, name), data, { mode: 0o600 });
    const runner = claudeRunnerPath();
    const result: Outcome = { reason: "completed", code: null, signal: null, stdout: "", evidenceDir };
    let stderr = "", ioError: string | undefined, stdoutTruncated = false, stderrTruncated = false;
    // Live transcript (Orca spec 2026-10-23 §10.2.1-§10.2.2): the runner writes the call's transcript.jsonl; outcome.json
    // records where it stopped recording, read from its marker once the call has ended.
    const transcriptPath = join(evidenceDir, "transcript.jsonl");
    let transcriptTruncatedAt: number | null = null, logsCreated = false;
    // Activity watchdog (spec 2026-10-21 §2.3): recorded in outcome.json when the call was stopped as stalled.
    let idle: IdleSnapshotV1 | null = null;
    // --allowedTools takes a list: it goes before --model, so the list ends at an option and never swallows the prompt.
    const allow = requiredCheckAllowRules(call.requiredChecks ?? []);
    // Per-contract tool rules (spec 2026-10-22 §4 claude): grants join the allow list on execute; network:false adds a
    // --disallowedTools list on every phase, also before --model (a list option). No rules ⇒ exactly the list above.
    const lists = phase === "single-call" ? { allow: allow.rules, disallow: [] } : claudeToolRuleArgs(call.toolRules, phase, allow.rules, requiredCheckAllowRules);
    // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.5): --add-dir is a list too, so it also goes before --model.
    const addDirs = call.addDirs ?? [];
    const extraArgs = [...(lists.allow.length === 0 ? [] : ["--allowedTools", ...lists.allow]), ...(lists.disallow.length === 0 ? [] : ["--disallowedTools", ...lists.disallow]), ...(addDirs.length === 0 ? [] : ["--add-dir", ...addDirs]), ...this.extraArgs];
    const persist = async (): Promise<Outcome> => {
      if (!logsCreated) await save("transcript.jsonl", "");
      else transcriptTruncatedAt = await transcriptTruncatedAtOf(transcriptPath);
      await save("outcome.json", JSON.stringify({
        reason: result.reason, code: result.code, signal: result.signal, evidenceDir,
        runner, claudeCommand: this.command, extraArgs, configDir: installation.configDir,
        ...(allow.notAllowed.length === 0 ? {} : { requiredChecksNotAllowed: allow.notAllowed }),
        ioError, stdoutTruncated, stderrTruncated, transcriptTruncatedAt, observedUsagePath: join(evidenceDir, OBSERVED_USAGE_FILE),
        ...(result.reason === "stalled" && idle !== null ? { idle } : {}),
      }, null, 2));
      return result;
    };
    if (call.abortSignal?.aborted) { result.reason = "aborted"; return persist(); }
    const timeout = Math.min(installation.timeoutMs, call.timeLimitMs);
    if (timeout <= 0) { result.reason = "timeout"; return persist(); }
    // Pre-create the raw logs with private permissions; the streams append to them.
    await save("stdout.json", ""); await save("stderr.log", ""); await save("transcript.jsonl", ""); logsCreated = true;
    // Orca #644 round eight: the runner writes a phase's context usage into this directory and never creates it.
    if (phase !== "single-call") prepareContextUsageDir(evidenceDir);
    // The environment is not recorded in request.json (spec M6); outcome.json names the command and arguments.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CCLOOP_CLAUDE_COMMAND: JSON.stringify(this.command),
      CCLOOP_CLAUDE_EXTRA_ARGS: JSON.stringify(extraArgs),
      CCLOOP_CLAUDE_OBSERVED_USAGE_PATH: join(evidenceDir, OBSERVED_USAGE_FILE),
      // Live transcript (spec §10.2.1): phases and single calls alike.
      CCLOOP_CLAUDE_TRANSCRIPT_PATH: transcriptPath,
      // A single call is never retried here (its caller owns retries); since Orca spec 2026-11-06 quota probe §4 step 2 it
      // records its signals too, so its failure is classified as a phase's is (singleCall, singleCallCauseOf).
      CCLOOP_CLAUDE_SIGNALS_PATH: join(evidenceDir, SIGNALS_FILE),
      // Orca #644 round eight: a phase's context occupancy; a single call writes none.
      ...(phase === "single-call" ? {} : { CCLOOP_CLAUDE_CONTEXT_USAGE_PATH: contextUsagePath(evidenceDir) }),
    };
    if (installation.configDir !== null) env.CLAUDE_CONFIG_DIR = installation.configDir;
    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [runner], {
        // Activity watchdog (spec 2026-10-21 §2.2 claude): fd 4 carries the runner's `{"openTools":n}` activity lines.
        cwd: call.cwd, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
        // Crash resume (2026-10-02), spec §3.1: fd 3 is a pipe this process never writes; its end closes only when this
        // process dies (or finish() destroys it), which is how the runner learns that its parent is gone.
        env: { ...env, CCLOOP_PARENT_WATCH_FD: "3", CCLOOP_CLAUDE_ACTIVITY_FD: "4" },
      });
      const out = new StringDecoder("utf8"), err = new StringDecoder("utf8");
      let outBytes = 0, errBytes = 0, done = false, exited = false;
      // Orca tester #397: one descriptor per file for the call instead of open+write+close per chunk. Both files were
      // pre-created above, so their modes are unchanged and chunks land in the order they arrive.
      let stdoutFd: number | undefined, stderrFd: number | undefined;
      let killTimer: NodeJS.Timeout | undefined, drainTimer: NodeJS.Timeout | undefined;
      // ESRCH: the group is gone. EPERM: on macOS kill() answers EPERM for a group whose members have all died but are not yet
      // reaped -- the window between the grace SIGKILL and finish()'s own SIGKILL. Nothing is left to signal in either case;
      // treating EPERM as io-error rewrote a stop already decided (Orca session f2558b8e; same class as the codex runner's).
      const kill = (signal: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        try { process.kill(-child.pid, signal); }
        catch (e) { const code = (e as NodeJS.ErrnoException).code; if (code !== "ESRCH" && code !== "EPERM") { ioError = String(e); result.reason = "io-error"; } }
      };
      const finish = () => {
        if (done) return;
        done = true;
        kill("SIGKILL");
        clearTimeout(timer); clearTimeout(killTimer); clearTimeout(drainTimer); watch.stop();
        call.abortSignal?.removeEventListener("abort", abort);
        result.stdout += out.end(); stderr += err.end();
        // Every accepted chunk is already on disk; a failing close cannot change that.
        try {
          if (stdoutFd !== undefined) closeSync(stdoutFd);
          if (stderrFd !== undefined) closeSync(stderrFd);
        } catch { /* nothing left to record */ } finally { stdoutFd = undefined; stderrFd = undefined; }
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        (child.stdio[3] as { destroy?: () => void } | null)?.destroy?.();
        (child.stdio[4] as { destroy?: () => void } | null)?.destroy?.();
        resolve();
      };
      const stop = (reason: Outcome["reason"]) => {
        if (done || killTimer) return;
        if (result.reason === "completed") result.reason = reason;
        kill("SIGTERM");
        killTimer = setTimeout(() => { kill("SIGKILL"); finish(); }, call.stopGraceMs ?? installation.killGraceMs);
      };
      const abort = () => stop("aborted");
      const timer = setTimeout(() => stop("timeout"), timeout);
      const watch = new IdleWatch(effectiveIdleTimeoutMs(installation), () => { idle = watch.snapshot(); stop("stalled"); }, call.idleLedger);
      const activity = child.stdio[4] as NodeJS.ReadableStream | null;
      activity?.on("data", lineFeeder((line) => {
        watch.activity();
        try {
          const report = JSON.parse(line) as { openTools?: unknown; observedTokens?: unknown };
          if (typeof report.openTools === "number") watch.reportOpenTools(report.openTools);
          if (typeof report.observedTokens === "number") call.onObservedUsage?.(report.observedTokens);
        } catch { /* activity only */ }
      }));
      activity?.on("error", () => {});
      watch.start();
      const writeRequest = async () => {
        await save("request.json", JSON.stringify(request, null, 2));
        child.stdin.end(JSON.stringify(request));
      };
      child.on("error", () => { result.reason = "spawn-error"; finish(); });
      child.stdin.on("error", (e) => { ioError = String(e); if (!exited) stop("io-error"); });
      child.stdout.on("data", (b: Buffer) => {
        if (done) return;
        const kept = b.subarray(0, Math.max(0, LIMIT - outBytes)); outBytes += b.length;
        try {
          stdoutFd ??= openSync(join(evidenceDir, "stdout.json"), "a");
          for (let offset = 0; offset < kept.length;) offset += writeSync(stdoutFd, kept, offset, kept.length - offset);
        } catch (e) { ioError = String(e); stop("io-error"); }
        result.stdout += out.write(kept);
        if (outBytes > LIMIT) { stdoutTruncated = true; stop("output-limit"); }
      });
      child.stderr.on("data", (b: Buffer) => {
        if (done) return;
        const kept = b.subarray(0, Math.max(0, LIMIT - errBytes)); errBytes += b.length;
        try {
          stderrFd ??= openSync(join(evidenceDir, "stderr.log"), "a");
          for (let offset = 0; offset < kept.length;) offset += writeSync(stderrFd, kept, offset, kept.length - offset);
        } catch (e) { ioError = String(e); stop("io-error"); }
        stderr += err.write(kept);
        if (errBytes > LIMIT) { stderrTruncated = true; stop("output-limit"); }
      });
      child.on("exit", (code, signal) => {
        exited = true; result.code = code; result.signal = signal;
        if (result.reason === "completed" && (code !== 0 || signal !== null)) result.reason = "exit-error";
        if (!done) drainTimer = setTimeout(finish, 1000);
      });
      child.on("close", finish);
      call.abortSignal?.addEventListener("abort", abort, { once: true });
      if (call.abortSignal?.aborted) abort();
      child.once("spawn", () => {
        void (async () => {
          try {
            const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(child.pid)], { env: { ...process.env, TZ: "UTC", LC_ALL: "C" }, timeout: 1000 });
            if (!stdout.trim()) throw new Error("process identity unavailable");
            const registration = { pid: child.pid!, pgid: child.pid!, startedAt: stdout.trim(), phase };
            await save("process.json", JSON.stringify(registration, null, 2));
            // Registered before the prompt exists anywhere the runner can read it (spec §4.7, §9 criterion 4).
            await call.onProcessRegistered?.(registration);
            if (!done && result.reason === "completed") await writeRequest();
          } catch (e) { ioError = String(e); stop("io-error"); }
        })();
      });
    });
    return persist();
  }

  /**
   * Failure causes (ccloop spec 2026-10-21-failure-causes-and-transient-retries-design.md §4): a phase call that failed for a
   * transient cause (rate limit, provider 5xx) is called again after a bounded wait, but only when the runner saw no tool
   * use -- claude phases are not sandboxed read-only, so work observed means the worktree may have changed. A runner-built
   * partial is a result, never retried; it carries its cause (non-enumerable, so execution.json is unchanged).
   */
  private async phase<T>(request: ClaudePhaseRequest, context: AttemptContext, afterStop?: { stopGraceMs: number }): Promise<T> {
    return runWithTransientRetry<T>({
      limitMs: phaseLimitMs(this.config.installation.timeoutMs, context), delaysMs: this.retryDelaysMs, signal: context.abortSignal,
      attempt: async (tryLimitMs) => {
        const seen: { outcome?: Outcome } = {};
        try {
          const value = await this.phaseOnce<T>(request, tryContext(context, tryLimitMs), seen, afterStop);
          const partial = value as { partialOrigin?: unknown; failureType?: unknown } | null;
          if (partial !== null && typeof partial === "object" && partial.partialOrigin === "runner" && seen.outcome !== undefined) {
            // Activity watchdog (spec 2026-10-21 §2.3): a partial after an idle stop is `stalled`, named in its stopReason too.
            const stalled = seen.outcome.reason === "stalled";
            const classification = stalled ? { cause: "stalled" as const, workObserved: true, detail: null }
              : partial.failureType === "timeout" ? { cause: "budget-exhausted" as const, workObserved: true, detail: null } : await this.classify(seen.outcome);
            if (stalled) (partial as { failureMessage?: string }).failureMessage = `claude-stalled: ${String((partial as { failureMessage?: unknown }).failureMessage ?? "")}`;
            Object.defineProperty(partial, "failureCause", { value: { ...classification, retries: 0 }, enumerable: false, configurable: true, writable: true });
          }
          return { ok: true, value, evidenceDir: seen.outcome?.evidenceDir ?? context.runDir };
        } catch (error) {
          const outcome = seen.outcome;
          let classification: CallClassification | null;
          if (error instanceof ClaudeNeverStartedError) classification = { cause: isExecutableMissing(error.spawnError) ? "executable-missing" : "unknown", workObserved: false, detail: error.spawnError };
          else if (outcome === undefined) classification = { cause: "unknown", workObserved: true, detail: null };
          else if (outcome.reason === "aborted") classification = null;
          else if (outcome.reason === "timeout") classification = { cause: "budget-exhausted", workObserved: true, detail: null };
          else if (outcome.reason === "stalled") classification = { cause: "stalled", workObserved: (await this.classify(outcome)).workObserved, detail: null };
          else classification = await this.classify(outcome);
          // Orca tester issue #274 (as omp's, issue 125): an execute answer the strict shape refused names what it refused; cause unchanged.
          const formatDetail = (error as { formatDetail?: unknown }).formatDetail;
          if (classification !== null && typeof formatDetail === "string") classification = { ...classification, detail: formatDetail };
          // *** ERRATUM (Orca tester #347, session 4389b15f, 2026-11-18): "cause unchanged" above holds for that line only; the
          // next line gives such an answer its own cause (failure-causes spec, Correction 2026-11-18). ***
          // Orca tester #347: the signals' tool uses (workObserved: toolUses > 0, true when the signals are missing) are the work seen.
          // Only a call whose signals record no typed assistant error is refined: claudeErrorCause answers `unknown` for a typed
          // error it does not map, and that error and its text (the detail) are the provider's facts, not a missing answer.
          if (outcome === undefined || await this.assistantErrorOf(outcome) === null) classification = withExecuteAnswerCause(classification, error, classification?.workObserved ?? true);
          const observed = (error as { observedTokens?: unknown }).observedTokens;
          const observation: TryObservation = (error as { neverStarted?: unknown }).neverStarted === true ? { kind: "rule0" }
            : typeof observed === "number" && observed > 0 ? { kind: "tokens", tokens: observed } : { kind: "null" };
          return { ok: false, error: error as Error, evidenceDir: outcome?.evidenceDir ?? context.runDir, classification,
            retrySafe: classification !== null && !classification.workObserved, observation };
        }
      },
    });
  }

  /** Orca tester #347: the typed assistant error the runner's signals recorded, or null (none, or no readable signals). */
  private async assistantErrorOf(outcome: Outcome): Promise<string | null> {
    let text: string | null = null;
    try { text = await readFile(join(outcome.evidenceDir, SIGNALS_FILE), "utf8"); } catch { text = null; }
    return text === null ? null : parseClaudeSignals(text)?.assistantError ?? null;
  }

  /** Spec §3 claude: the runner's signals file; missing or unparseable ⇒ work assumed, cause unknown (round 2 I-C). */
  private async classify(outcome: Outcome): Promise<CallClassification> {
    let text: string | null = null;
    try { text = await readFile(join(outcome.evidenceDir, SIGNALS_FILE), "utf8"); } catch { text = null; }
    return classifyClaudeCall(text === null ? null : parseClaudeSignals(text));
  }

  private async phaseOnce<T>(request: ClaudePhaseRequest, context: AttemptContext, seen: { outcome?: Outcome }, afterStop?: { stopGraceMs: number }): Promise<T> {
    // Plan is read-only and is not asked to run checks; execute and verify are.
    // Multi-repo runs (spec §11.5): the extra repositories' checks are allowed too.
    const requiredChecks = request.phase === "plan" ? [] : [...context.contract.verification.requiredChecks, ...(context.extraWorktrees ?? []).flatMap((extra) => extra.requiredChecks)];
    const outcome = await this.run(request, { ...this.call(context), requiredChecks, toolRules: context.contract.executionPolicy.toolRules, ...(afterStop ? { stopGraceMs: afterStop.stopGraceMs } : {}) });
    seen.outcome = outcome;
    throwIfNeverStarted(outcome);
    // Consolidation step 1 (spec §5.1, §5.2): after a stop, an execute runner that exited cleanly and printed a JSON object
    // printed the phase's result (its post-SIGTERM partial, or a complete answer it already had). A result without
    // tokenUsage carries the usage observed before the stop; no observation leaves it absent, never 0.
    if (afterStop !== undefined && (outcome.reason === "aborted" || outcome.reason === "timeout" || outcome.reason === "stalled") && outcome.code === 0 && outcome.signal === null) {
      const written = parseObject(outcome.stdout);
      if (written !== undefined) {
        const usageEvidence = (written as { usageEvidence?: unknown }).usageEvidence;
        if (usageEvidence !== undefined) await writeFile(join(outcome.evidenceDir, "usage.json"), JSON.stringify(usageEvidence, null, 2), { mode: 0o600 });
        if ((written as { tokenUsage?: unknown }).tokenUsage === undefined) {
          const observed = await readObservedTokens(join(outcome.evidenceDir, OBSERVED_USAGE_FILE));
          if (observed !== null) (written as { tokenUsage?: number }).tokenUsage = observed;
        }
        return (request.phase === "execute" ? await decodeClaudeExecute(written, outcome.evidenceDir) : written) as T;
      }
    }
    if (outcome.reason === "aborted") throw new ClaudePhaseAborted(outcome.evidenceDir, await readObservedTokens(join(outcome.evidenceDir, OBSERVED_USAGE_FILE)));
    if (outcome.reason !== "completed") {
      // Orca ruling 26 (Orca ledger 2026-09-27-single-call-estimate §3.21; session c85d2c4e, 2026-09-28): a phase that
      // timed out or failed still spent what claude streamed before it ended, as singleCall already reports; the error
      // carries that observation (observedTokensOf) so runLoop books it, null when there is none -- never 0.
      // *** ERRATUM (crash resume, 2026-10-02, Orca session ece96b67; ccloop spec 2026-10-02-crash-resume-and-orphan-reaping-design.md
      // §3.2) -- "never 0" no longer holds for the never-started answer: throwIfNeverStarted above raises an error carrying
      // neverStarted, which observedTokensOf answers 0 for. This error (timed out / failed after claude started) is unchanged. ***
      throw Object.assign(new Error(`claude-${outcome.reason}: ${outcome.evidenceDir}`), {
        observedTokens: await readObservedTokens(join(outcome.evidenceDir, OBSERVED_USAGE_FILE)),
        // Orca tester #347: claude ended the execute call without an answer; the try is classified by the tool uses seen.
        ...(request.phase === "execute" && outcome.reason === "exit-error" && await runnerAnswerMissing(outcome.evidenceDir) ? { executeAnswer: executeAnswerForm(null, null) } : {}),
      });
    }
    let parsed: unknown;
    try { parsed = JSON.parse(outcome.stdout); } catch { parsed = undefined; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      await writeFile(join(outcome.evidenceDir, "decode-error.txt"), "runner stdout is not a JSON object", { mode: 0o600 });
      throw new Error(`claude-result-invalid: ${outcome.evidenceDir}`);
    }
    const usageEvidence = (parsed as { usageEvidence?: unknown }).usageEvidence;
    if (usageEvidence !== undefined) await writeFile(join(outcome.evidenceDir, "usage.json"), JSON.stringify(usageEvidence, null, 2), { mode: 0o600 });
    return (request.phase === "execute" ? await decodeClaudeExecute(parsed, outcome.evidenceDir, true) : parsed) as T;
  }

  private call(context: AttemptContext): ClaudeCall {
    return {
      runDir: context.runDir, attempt: context.attempt, cwd: context.worktreePath,
      timeLimitMs: context.state.budgetSnapshot.timeRemainingMs,
      abortSignal: context.abortSignal, onProcessRegistered: context.onProcessRegistered, onObservedUsage: context.onObservedUsage,
      idleLedger: context.idleLedger,
      ...(context.extraWorktrees === undefined && context.handoff === undefined ? {} : { addDirs: [
        ...(context.extraWorktrees ?? []).map((extra) => extra.worktreePath),
        // Task handoffs (Orca follow-up G §10.2): the handoff directories, after the extra worktrees.
        ...(context.handoff === undefined ? [] : [context.handoff.inputDir, context.handoff.outputDir]),
      ] }),
    };
  }

  private base(context: AttemptContext) {
    return { attempt: context.attempt, runDir: context.runDir, worktreePath: context.worktreePath };
  }

  plan(context: AttemptContext): Promise<AttemptPlan> {
    return this.phase<AttemptPlan>({ phase: "plan", prompt: buildPlannerPrompt(context.contract, context.lastFailure, context.priorFailures, context.operatorNote, context), ...this.base(context) }, context);
  }

  async execute(context: AttemptContext): Promise<ExecutePhaseResult> {
    // Per-contract tool rules (spec 2026-10-22 §5 "Prompt"): the prompt names only what this argv grants.
    const toolRules = context.contract.executionPolicy.toolRules;
    try {
      const result = await this.phase<ExecutionResult>({
        phase: "execute", prompt: buildExecutorPrompt(context, toolRules === undefined ? {} : { toolRuleRows: claudeToolRuleRows(toolRules, this.effectiveCommand, requiredCheckAllowRules).rows }), ...this.base(context),
        partialOutcomeRecoveryWindowMs: context.contract.executionPolicy.partialOutcomeRecoveryWindowMs,
      }, context, { stopGraceMs: Math.max(this.config.installation.killGraceMs, context.contract.executionPolicy.partialOutcomeRecoveryWindowMs + PARTIAL_FLUSH_MARGIN_MS) });
      if (Object.hasOwn(result, "taskResult")) result.taskResult = boundedTaskResult(result.taskResult);
      // Reported decisions and debug (spec 2026-10-20 §4.1): the same unreported step as codex and omp.
      return dropUnreported(result);
    } catch (error) {
      // As CodexAdapter (Orca claude stream usage, 2026-09-27): an aborted execute that was observed spending tokens
      // throws, so runLoop can settle that usage; one that was not keeps answering null exactly as before.
      // The test is the observation itself, not the error's class: an abort racing the runner's own never-started answer
      // surfaces as ClaudeNeverStartedError (observed 0), which must reach runLoop like an aborted phase that spent tokens.
      if (context.abortSignal?.aborted && observedTokensOf(error) === null) return null;
      throw error;
    }
  }

  verify(context: AttemptContext): Promise<VerificationResult> {
    return this.phase<VerificationResult>({ phase: "verify", prompt: buildVerifierPrompt(context), ...this.base(context) }, context);
  }

  /**
   * Orca single-call estimate (2026-09-27), spec §5.4: one call with the request's schema, every tool off and the output
   * capped (the runner's single-call branch), registered before its prompt is written, like every phase. An abort
   * carries the usage claude streamed before it; an answer with no structured object carries the usage it spent.
   */
  async singleCall(request: SingleCallRequest): Promise<SingleCallResult> {
    const outcome = await this.run(
      { phase: "single-call", prompt: request.prompt, attempt: 1, runDir: request.runDir, cwd: request.cwd, schema: request.responseSchema, maxOutputTokens: request.maxOutputTokens },
      { runDir: request.runDir, attempt: 1, cwd: request.cwd, timeLimitMs: request.timeoutMs, abortSignal: request.signal, onProcessRegistered: request.onProcessRegistered },
    );
    throwIfNeverStarted(outcome);
    if (outcome.reason === "aborted") throw new ClaudePhaseAborted(outcome.evidenceDir, await readObservedTokens(join(outcome.evidenceDir, OBSERVED_USAGE_FILE)));
    if (outcome.reason !== "completed") {
      // Final review of the single-call estimate (2026-09-28): a call that timed out or failed still spent what claude
      // streamed before it ended; that observation rides on the error (observedTokensOf), null when there is none.
      // Activity watchdog (spec 2026-10-21 §2.4): a stalled single call names its cause; its caller owns retries.
      throw Object.assign(new Error(`claude-${outcome.reason}: ${outcome.evidenceDir}`), {
        observedTokens: await readObservedTokens(join(outcome.evidenceDir, OBSERVED_USAGE_FILE)),
      }, outcome.reason === "stalled" ? { failureCause: { cause: "stalled", workObserved: false, detail: null, retries: 0 } } : {},
      // Orca spec 2026-11-06 quota probe §4 step 2: the cause the phase path computes for the same outcome, for the record.
      singleCallCauseOf(outcome.reason === "timeout" ? { cause: "budget-exhausted", workObserved: true, detail: null }
        : outcome.reason === "stalled" ? { cause: "stalled", workObserved: false, detail: null } : await this.classify(outcome)));
    }
    // Orca spec 2026-11-06 quota probe §4 step 2: the signals are kept only to classify a failure; a call that ran to its
    // end leaves its evidence directory as before.
    await rm(join(outcome.evidenceDir, SIGNALS_FILE), { force: true });
    let parsed: unknown;
    try { parsed = JSON.parse(outcome.stdout); } catch { parsed = undefined; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      await writeFile(join(outcome.evidenceDir, "decode-error.txt"), "runner stdout is not a JSON object", { mode: 0o600 });
      throw new Error(`claude-result-invalid: ${outcome.evidenceDir}`);
    }
    const answer = parsed as { output?: unknown; outputError?: unknown; usageEvidence?: unknown; tokenUsage?: unknown; modelUsage?: unknown };
    const usageEvidence = answer.usageEvidence ?? null;
    if (usageEvidence !== null) await writeFile(join(outcome.evidenceDir, "usage.json"), JSON.stringify(usageEvidence, null, 2), { mode: 0o600 });
    const tokenUsage = typeof answer.tokenUsage === "number" && Number.isSafeInteger(answer.tokenUsage) && answer.tokenUsage >= 0 ? answer.tokenUsage : null;
    const output = answer.output;
    if (answer.outputError !== null || output === null || typeof output !== "object" || Array.isArray(output)) {
      throw new SingleCallOutputInvalid(outcome.evidenceDir, tokenUsage, usageEvidence);
    }
    // Orca accounts plan B2 (2026-10-07): the runner's per-model breakdown, only when it printed one (buildModelUsage);
    // the usage event's schema checks it again before it is booked: a malformed one is refused there (control-usage-invalid)
    // and the run fails rather than booking it.
    return { output, tokenUsage, usageEvidence, ...(Array.isArray(answer.modelUsage) ? { modelUsage: answer.modelUsage as ModelUsageV1[] } : {}) };
  }
}
