import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { readEvidence } from "./evidence.js";
import { isTerminalRunStatus } from "../state/stateMachine.js";
import type { RunState, RunStatus } from "../state/types.js";
import { ControlProtocolError, type StartEnvelopeV3 } from "./protocol.js";
import { readPrivateFile } from "./paths.js";
import { readUsageEvents, type UsageEventV1 } from "./usage.js";
import { readHandoffCandidate, type CandidateV1 } from "./handoff.js";
import { proveStopped, type StopProofV1 } from "./stopProof.js";
import { inspectStart, type ExecutionStatusV1 } from "./accept.js";
import { readAcceptedOptional } from "./store.js";
import { readToolRulesReport } from "./toolRulesReport.js";
import { ATTEMPT, CALL, PHASE, listTranscripts, realDirectories, type TranscriptEntryV1 } from "./transcripts.js";
import { observedUsageLowerBound } from "./usageLowerBound.js";
import { contextUsageOf, type ContextUsageV1 } from "./contextUsage.js";
import { lstat, readdir } from "node:fs/promises";
import { readCleanupFailure, sessionRemains, type LiveUsage } from "../runtime/codex/liveUsage.js";
import { existsSync } from "node:fs";
import { readLiveNoteDeliveries, type LiveNoteDeliveryV1 } from "./liveNotes.js";
import { workerLiveness, workerReportApplies, type WorkerLivenessV1 } from "./workerLiveness.js";
import { readAttemptRecord, type AttemptRecordV1 } from "./attemptRecord.js";

/** Orca labels and progress spec §3.2 (2026-09-28): the loop's latest state, as Orca shows a task's step. */
export interface ProgressV1 {
  status: RunStatus;
  currentAttempt: number;
  attemptsUsed: number;
  attemptsRemaining: number;
  lastTransitionAt: string;
}

export interface CollectionV1 {
  events: UsageEventV1[];
  candidate: (Omit<CandidateV1, "stopProof"> & { stopProof: StopProofV1 | null }) | null;
  terminal: RunState | null;
  /** Running or terminal alike; null before the loop wrote any state. */
  progress: ProgressV1 | null;
  /**
   * Reported decisions and debug (spec 2026-10-20 §4.3): what the collected candidate's attempt reported, carried
   * opaquely for Orca. Absent (never null) when there is no candidate or its attempt reported none.
   */
  decisions?: unknown;
  debug?: unknown;
  /** Orca's flow-step report (spec 2026-10-22-flow-answer-key-design.md §4 item 7), read the same way as debug. */
  flow?: unknown;
  /**
   * Failure causes (ccloop spec 2026-10-21-failure-causes-and-transient-retries-design.md §5): why the run failed or was
   * exhausted, present iff `terminal` is non-null and the state has one. Top level, not inside `terminal`, so both strict
   * terminal schemas and the frozen protocol-3 projection stay as they are.
   */
  failureCause?: import("../runtime/failureCause.js").RunFailureCauseV1;
  /**
   * Orca #273 (spec Orca 2026-11-12-worker-lost-recovery-design.md §4.1): whether the run's worker still exists, present
   * only when a loop run (not a saved-result recovery) has a claimed launch, no candidate and no terminal -- the situation
   * in which Orca would otherwise wait forever -- and only when the worker is not alive (`lost` or `undetermined`), so an
   * in-flight run's answer is unchanged. `lost` is what `settle-lost-worker` acts on.
   * Orca tester follow-up I: also present for a loop run whose candidate has no stop proof (launch `claimed` or `sealed`)
   * when that worker is not alive -- it died between writing its candidate and releasing its lease.
   */
  worker?: WorkerLivenessV1;
  /** Exact allowlist misses of a human-blocked terminal, outside either protocol's frozen terminal projection. */
  pathPolicyMisses?: NonNullable<RunState["pathPolicyMisses"]>;
  /**
   * Per-contract tool rules (spec 2026-10-22 §5): the run's report, present iff the contract has toolRules and
   * run/tool-rules.json exists. Top level, like failureCause; absent otherwise, so no existing caller sees new bytes.
   */
  toolRules?: import("../runtime/toolRules.js").ToolRulesReportV1;
  /**
   * Live transcript (Orca spec 2026-10-23-live-transcript-design.md §10.2.4): one entry per agent call of the run, present iff
   * there is at least one; absent otherwise, like toolRules. Advertised by `features.transcripts: "v1"`.
   */
  transcripts?: TranscriptEntryV1[];
  /**
   * Live token ceiling (Orca tester follow-up G part 2): the stop record of a run that ended at its live ceiling, present iff
   * the terminal state has one. Top level, like failureCause, so the strict terminal schemas stay as they are.
   */
  liveCeilingStop?: NonNullable<RunState["liveCeilingStop"]>;
  /**
   * Task handoffs (Orca spec 2026-11-12 tester follow-up G §10.2): present iff the envelope has work.handoff; each file is
   * present iff it is a regular file in the output directory (a symlink or a missing directory is an absence).
   */
  handoffFiles?: { handoff: HandoffFileV1; summary: HandoffFileV1 };
  /** Live notes (Orca follow-up G Part 5): ccloop's acknowledgements, present iff run/live-notes-delivered.json exists. */
  liveNotes?: { delivered: LiveNoteDeliveryV1[] };
  /** Orca #116: the floor observedUsageLowerBound found; absent when there is none. For display, never booked. */
  // *** ERRATUM (Orca spec 2026-11-06-soft-mode-loop-run-settlement-design.md §3.2, §6; Orca session 86352010) -- "never booked" no longer holds in an unlimited group: under that design Orca books this floor (0 when there is none) as the run's approximate work usage under its own principal `orca-auto`, and saved-result recovery checks that booking (src/control/savedResultRecovery.ts, `approximate-floor`). It is still a floor, never an exact figure; a finite group still never books it. ***
  // *** ERRATUM (Orca #116, tester follow-up F §2, Orca commit "feat(control): settle a finite run's unknown usage at ccloop's observed floor, explicitly (#116)") -- "a finite group still never books it" no longer holds: a person or socket agent may now explicitly book this floor (it must be positive) for a finite remainder under their own principal, marker `observed-floor`, and saved-result recovery checks that booking as it checks `approximate-floor`. ***
  usageLowerBound?: { tokens: number };
  /** Current Codex response observation only; never a ledger event or settled usage. */
  liveUsage?: LiveUsage;
  /** Orca #644 round eight: the loop phases' context occupancy; present iff the envelope carries work.contextUsage "v1" and a
   * call left a reading. Advisory. */
  contextUsage?: ContextUsageV1;
  /**
   * Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.6): one entry per extra repository, contract order, present
   * iff the contract has additionalRepos. changedPaths is ccloop's own observation of the current attempt (§11.3), [] before
   * there is one. Top level, like toolRules, so the protocol-3 terminal projection is untouched.
   */
  dirs?: CollectedDirV1[];
  /**
   * Orca tester #349 (human's ruling, session 4389b15f, 2026-11-18): the run's Codex sessions ccloop could not delete
   * (session-cleanup-failed.json) and that are still in their private home -- a standing notice until the sweep or a
   * person deletes the session. Absent when there is none, so no existing caller sees new bytes.
   */
  sessionCleanup?: SessionCleanupEntryV1[];
  /**
   * Change-sized runs (Orca spec 2026-11-19-change-sized-runs-design.md §6.1): how the run's current attempt ended, recorded as a
   * commit. Present iff the envelope carries work.attemptDelivery and there is a candidate (a terminal state or a sealed
   * boundary); absent otherwise, so no existing caller sees new bytes. A record the worker did not leave is `record-failed`.
   */
  attempt?: AttemptRecordV1;
  /**
   * Memory in runs (Orca spec 2026-11-20-memory-in-runs-and-read-api-design.md §3): the current attempt's bundle identity,
   * from the accepted envelope. Present iff the envelope carries work.memory; never null, and the text is not echoed
   * (Orca's stored envelope already names the same hash). Top level, like attempt, so the strict terminal schemas stay.
   */
  memory?: { sha256: string; ids: number[]; tokens: number };
}

export interface SessionCleanupEntryV1 { threadId: string; home: string; state: "failed" | "retry-failed"; detail: string;
  /** Orca #349 review: the delete's recorded argv and the HOME it ran with, for the person's manual delete. */
  command?: string[]; userHome?: string }

/** A malformed record, or a call the sweep cleaned since, is left out rather than failing collect. */
async function sessionCleanupOf(sourceDir: string): Promise<SessionCleanupEntryV1[]> {
  const entries: SessionCleanupEntryV1[] = [];
  const kindDir = join(sourceDir, "run", "codex");
  for (const { name: attempt } of await realDirectories(kindDir, ATTEMPT)) {
    for (const { name: phase } of await realDirectories(join(kindDir, attempt), PHASE)) {
      for (const { name: call } of await realDirectories(join(kindDir, attempt, phase), CALL)) {
        const dir = join(kindDir, attempt, phase, call);
        const failure = readCleanupFailure(dir);
        if (failure === null || existsSync(join(dir, "session-cleaned.json"))) continue;
        let remains: boolean;
        try { remains = sessionRemains(failure.home, failure.threadId); } catch { remains = true; }
        const command = Array.isArray(failure.command) && failure.command.length > 0 && failure.command.every((part) => typeof part === "string" && part !== "") ? failure.command : undefined;
        if (remains) entries.push({ threadId: failure.threadId, home: failure.home, state: failure.state, detail: failure.detail,
          ...(command === undefined ? {} : { command }), ...(typeof failure.userHome === "string" && failure.userHome !== "" ? { userHome: failure.userHome } : {}) });
      }
    }
  }
  return entries;
}

export interface HandoffFileV1 { present: boolean; bytes: number | null }

async function handoffFileOf(path: string): Promise<HandoffFileV1> {
  try {
    const metadata = await lstat(path);
    return metadata.isFile() ? { present: true, bytes: metadata.size } : { present: false, bytes: null };
  } catch {
    return { present: false, bytes: null };
  }
}

/** A malformed acknowledgement file is left out rather than failing the collect. */
async function liveNotesOf(sourceDir: string): Promise<CollectionV1["liveNotes"]> {
  try {
    const delivered = await readLiveNoteDeliveries(sourceDir);
    return delivered === null ? undefined : { delivered };
  } catch {
    return undefined;
  }
}

export interface CollectedDirV1 {
  key: string;
  resultRepo: string;
  changedPaths: string[];
  /** Review M7 (Orca spec §7.3): the attempt's commit in that repository, from run/attempts/<n>/commits.json; null before
   * the attempt is published, and after a crash resume (which writes no commits.json). */
  attemptSha: string | null;
}

/** Spec §11.6: run/attempts/<currentAttempt>/dirs.json, written by the run loop after execute; absent ⇒ []. */
async function dirsOf(sourceDir: string, keys: string[], state: unknown): Promise<CollectedDirV1[]> {
  const attempt = state === null ? 0 : (state as { currentAttempt: number }).currentAttempt;
  const read = async (name: string): Promise<unknown> => {
    if (attempt < 1) return undefined;
    try {
      return JSON.parse((await readPrivateFile(sourceDir, join(sourceDir, "run", "attempts", String(attempt), name))).toString("utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  };
  const observed = await read("dirs.json");
  const commits = await read("commits.json") as Record<string, { sha?: unknown }> | undefined;
  const byKey = new Map(Array.isArray(observed) ? observed.map((entry) => [(entry as { key?: unknown }).key, (entry as { changedPaths?: unknown }).changedPaths]) : []);
  return keys.map((key) => {
    const changed = byKey.get(key);
    const sha = commits !== null && typeof commits === "object" ? commits[key]?.sha : undefined;
    return { key, resultRepo: `repos/${key}`, changedPaths: Array.isArray(changed) && changed.every((path) => typeof path === "string") ? changed as string[] : [],
      attemptSha: typeof sha === "string" && sha.length > 0 ? sha : null };
  });
}

const safe = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

// Orca labels and progress spec §8 R17: loop-state.json is checked for the fields progress takes, never cast.
const loopStateProgressSchema = z.object({
  status: z.enum(["queued", "planning", "executing", "verifying", "succeeded", "blocked_waiting_human", "exhausted", "cancelled", "failed"]),
  currentAttempt: safe,
  attemptsUsed: safe,
  lastTransitionAt: z.string().min(1),
  budgetSnapshot: z.object({ attemptsRemaining: safe }).passthrough(),
}).passthrough();

/**
 * The one read of run/loop-state.json per collect, so `terminal` and `progress` describe the same moment of the run
 * (Task 6 fix round 1). No file (ENOENT) is null; bytes that are not JSON are control-terminal-invalid. The parsed value
 * is boxed so a file holding the JSON literal `null` stays distinct from no file at all.
 */
async function readLoopStateJson(sourceDir: string): Promise<{ state: unknown } | null> {
  const target = join(sourceDir, "run", "loop-state.json");
  try {
    return { state: JSON.parse((await readPrivateFile(sourceDir, target)).toString("utf8")) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError) throw new ControlProtocolError("control-terminal-invalid");
    throw error;
  }
}

/**
 * Orca labels and progress spec §3.2: the progress collect answers on every call, for a loop still running and for one
 * that ended alike. A loop state that lacks a field progress takes is control-terminal-invalid -- the code a loop state
 * that is not JSON already answers.
 */
function progressOf(state: unknown): ProgressV1 {
  const parsed = loopStateProgressSchema.safeParse(state);
  if (!parsed.success) throw new ControlProtocolError("control-terminal-invalid");
  const { status, currentAttempt, attemptsUsed, lastTransitionAt, budgetSnapshot } = parsed.data;
  return { status, currentAttempt, attemptsUsed, attemptsRemaining: budgetSnapshot.attemptsRemaining, lastTransitionAt };
}

function terminalOf(state: unknown, protocol: number): RunState | null {
  const run = state as RunState;
  if (!isTerminalRunStatus(run.status)) return null;
  if (protocol === 4) { const {savedResult:_private,failureCause:_topLevel,pathPolicyMisses:_pathEvidence,liveCeilingStop:_ceilingStop,...core}=run;return core; }
  // Internal extensions must never change the frozen finite protocol-3 projection.
  return {
    status: run.status, currentAttempt: run.currentAttempt, attemptsUsed: run.attemptsUsed,
    lastTransitionAt: run.lastTransitionAt, waitingOnHuman: run.waitingOnHuman, stopReason: run.stopReason,
    budgetSnapshot: { attemptsRemaining: run.budgetSnapshot.attemptsRemaining,
      timeRemainingMs: run.budgetSnapshot.timeRemainingMs, tokenBudgetRemaining: run.budgetSnapshot.tokenBudgetRemaining },
    recentFailures: run.recentFailures,
  };
}

export function candidateOf(candidate: CandidateV1, proof: StopProofV1 | null): NonNullable<CollectionV1["candidate"]> {
  const { groupId, workItemId, taskId, runId, generation, graphVersion, targetVersion,
    checkpointId, usageHighWater, result, artifacts, snapshot, missing, unresolvedRequestIds, terminalOutcome, handoff, verificationOnly } = candidate;
  return { groupId, workItemId, taskId, runId, generation, graphVersion, targetVersion,
    checkpointId, usageHighWater, result, artifacts, snapshot, missing, unresolvedRequestIds, stopProof: proof, terminalOutcome, handoff,
    ...(verificationOnly===true?{verificationOnly:true as const}:{}) };
}

/**
 * Reported decisions and debug (spec 2026-10-20 §4.3): read from the candidate's kept copy of its attempt's execution.json,
 * never from the live attempt directory. The candidate records no label for its artifacts, so the kept copy is found by
 * content: the live run/attempts/<currentAttempt>/execution.json is hashed and only an artifact of the candidate with that
 * hash is read. The attempt is the loop state's current one -- the one the candidate was built from (handoff.ts) -- and a
 * file that changed after the candidate kept it, or another attempt's file, matches no kept copy, so it is never reported.
 */
async function reportedOf(sourceDir: string, candidate: CandidateV1, state: unknown): Promise<Pick<CollectionV1, "decisions" | "debug" | "flow">> {
  const attempt = (state as { currentAttempt: number }).currentAttempt;
  if (attempt < 1) return {};
  let live: Buffer;
  try {
    live = await readPrivateFile(sourceDir, join(sourceDir, "run", "attempts", String(attempt), "execution.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const hash = createHash("sha256").update(live).digest("hex");
  const kept = candidate.artifacts.find((ref) => ref.hash === hash && ref.artifactId === `evidence-${hash}`);
  if (kept === undefined) return {};
  let execution: unknown;
  try { execution = JSON.parse((await readEvidence(sourceDir, kept)).toString("utf8")); } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  if (execution === null || typeof execution !== "object" || Array.isArray(execution)) return {};
  const fields = execution as Record<string, unknown>;
  return { ...(Object.hasOwn(fields, "decisions") ? { decisions: fields.decisions } : {}), ...(Object.hasOwn(fields, "debug") ? { debug: fields.debug } : {}),
    ...(Object.hasOwn(fields, "flow") ? { flow: fields.flow } : {}) };
}

async function currentCodexUsage(input: StartEnvelopeV3, progress: ProgressV1 | null): Promise<LiveUsage | undefined> {
  if (input.work.kind !== "loop" || progress === null || progress.currentAttempt < 1) return undefined;
  const phase = progress.status === "planning" ? "plan" : progress.status === "executing" ? "execute" : progress.status === "verifying" ? "verify" : null;
  if (phase === null) return undefined;
  const root = join(input.work.sourceDir,"run","codex",String(progress.currentAttempt),phase);
  let calls: string[];
  try { calls=await readdir(root); } catch(error) { if (["ENOENT","EACCES"].includes((error as NodeJS.ErrnoException).code??"")) return undefined; throw error; }
  for (const call of calls) {
    if (!call.startsWith("call-")) continue;
    const dir=join(root,call);
    try { await lstat(join(dir,"outcome.json")); continue; }
    catch(error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
    try {
      const value:unknown=JSON.parse((await readPrivateFile(input.work.sourceDir,join(dir,"live-usage.json"))).toString("utf8"));
      if (value!==null && typeof value==="object" && !Array.isArray(value)) {
        const usage=value as LiveUsage;
        if (usage.schema==="ccloop-live-usage-v1" && usage.runId===input.claim.runId && usage.attempt===progress.currentAttempt && usage.phase===phase && usage.callId===call) return usage;
      }
    } catch(error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
  }
  return undefined;
}

export async function collectExecution(input: StartEnvelopeV3, afterSeq: number): Promise<CollectionV1> {
  if (!safe.safeParse(afterSeq).success) throw new ControlProtocolError("control-collect-invalid");
  // Orca #273 follow-up (Orca handoff §4.0 item 5): the worker's liveness is judged BEFORE any run state is read. A worker
  // judged lost had stopped writing before the reads below, so they are its final state. Judged after them (as it was), a
  // worker that finished in between read as a stale in-flight snapshot plus `worker: lost`. Probed only for a launch that
  // could still need the report (claimed, or sealed beside an unproved candidate); whether it applies is decided below,
  // from the state read after it.
  const prior = await readAcceptedOptional(input.work.sourceDir);
  const judged = prior !== null && (workerReportApplies(input, prior, false, false) || workerReportApplies(input, prior, true, false))
    ? await workerLiveness(prior) : undefined;
  const events = (await readUsageEvents(input.work.sourceDir)).filter((event) => event.eventSeq > afterSeq);
  const storedCandidate = await readHandoffCandidate(input.work.sourceDir);
  const accepted = storedCandidate === null ? null : await readAcceptedOptional(input.work.sourceDir);
  const proof = accepted === null
    ? null
    : await proveStopped({ sourceDir: input.work.sourceDir, accepted });
  const loopState = await readLoopStateJson(input.work.sourceDir);
  const terminal = storedCandidate === null || loopState === null ? null : terminalOf(loopState.state, input.protocol);
  const failureCause = terminal === null ? undefined : (loopState!.state as RunState).failureCause;
  const liveCeilingStop = terminal === null ? undefined : (loopState!.state as RunState).liveCeilingStop;
  const pathPolicyMisses = terminal?.status === "blocked_waiting_human" && terminal.stopReason?.startsWith("allowlist miss: ")
    ? (loopState!.state as RunState).pathPolicyMisses : undefined;
  const declared = (input.work as { contract?: { executionPolicy?: { toolRules?: unknown } } }).contract?.executionPolicy?.toolRules;
  const toolRules = declared === undefined ? undefined : await readToolRulesReport(input.work.sourceDir);
  // progressOf validates the loop state (an unknown status is control-terminal-invalid) before its status is read here.
  const progress = loopState === null ? null : progressOf(loopState.state);
  const runFinal = proof !== null || (progress !== null && isTerminalRunStatus(progress.status));
  const transcripts = await listTranscripts(input.work.sourceDir, runFinal);
  const usageLowerBound = await observedUsageLowerBound(input.work.sourceDir);
  const liveUsage = await currentCodexUsage(input, progress);
  const contextUsage = input.work.kind === "loop" && input.work.contextUsage === "v1" ? await contextUsageOf(input.work.sourceDir) : null;
  const extraKeys = input.work.kind === "loop" ? input.work.contract.context.additionalRepos?.map((repo) => repo.key) : undefined;
  // Evaluated after progressOf, which has checked the loop state's currentAttempt.
  const dirs = extraKeys === undefined ? undefined : await dirsOf(input.work.sourceDir, extraKeys, loopState === null ? null : loopState.state);
  const handoffDirs = input.work.kind === "loop" ? input.work.handoff : undefined;
  const handoffFiles = handoffDirs === undefined ? undefined
    : { handoff: await handoffFileOf(join(handoffDirs.outputDir, "handoff.md")), summary: await handoffFileOf(join(handoffDirs.outputDir, "summary.md")) };
  const liveNotes = await liveNotesOf(input.work.sourceDir);
  const sessionCleanup = await sessionCleanupOf(input.work.sourceDir);
  const launch = storedCandidate === null ? await readAcceptedOptional(input.work.sourceDir) : accepted;
  // No judgment before the reads (the launch was claimed in between): none is made after them either; the next collect judges.
  const liveness = workerReportApplies(input, launch, storedCandidate !== null, terminal !== null, proof !== null) ? judged : undefined;
  // An alive worker is today's in-flight run: its collect answer stays byte for byte as it was (existing criteria pin it).
  const worker = liveness?.state === "alive" ? undefined : liveness;
  const attempt = input.work.kind === "loop" && input.work.attemptDelivery === "ref-v1" && storedCandidate !== null
    ? await attemptOf(input.work.sourceDir, progress) : undefined;
  // Memory in runs (Orca spec 2026-11-20 §3): the envelope's bundle identity, present iff it carried one.
  const memory = input.work.kind === "loop" ? input.work.memory : undefined;
  return {
    events,
    candidate: storedCandidate === null ? null : candidateOf(storedCandidate, proof),
    terminal,
    progress,
    // Evaluated after progressOf, which has checked the loop state's currentAttempt.
    ...(storedCandidate === null || loopState === null ? {} : await reportedOf(input.work.sourceDir, storedCandidate, loopState.state)),
    ...(failureCause === undefined ? {} : { failureCause }),
    ...(worker === undefined ? {} : { worker }),
    ...(liveCeilingStop === undefined ? {} : { liveCeilingStop }),
    ...(pathPolicyMisses === undefined ? {} : { pathPolicyMisses }),
    ...(toolRules === undefined ? {} : { toolRules }),
    ...(transcripts.length === 0 ? {} : { transcripts }),
    ...(usageLowerBound === null ? {} : { usageLowerBound: { tokens: usageLowerBound } }),
    ...(liveUsage === undefined ? {} : { liveUsage }),
    ...(contextUsage === null ? {} : { contextUsage }),
    ...(dirs === undefined ? {} : { dirs }),
    ...(handoffFiles === undefined ? {} : { handoffFiles }),
    ...(liveNotes === undefined ? {} : { liveNotes }),
    ...(sessionCleanup.length === 0 ? {} : { sessionCleanup }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(memory === undefined ? {} : { memory: { sha256: memory.sha256, ids: memory.ids, tokens: memory.tokens } }),
  };
}

/** A missing or malformed record is reported, never thrown: the run then has no recorded attempt, by name. */
async function attemptOf(sourceDir: string, progress: ProgressV1 | null): Promise<AttemptRecordV1> {
  const attempt = progress?.currentAttempt ?? 0;
  try {
    return await readAttemptRecord(sourceDir) ?? { attempt, sha: null, reason: "record-failed", detail: "attempt-record-missing" };
  } catch {
    return { attempt, sha: null, reason: "record-failed", detail: "attempt-record-invalid" };
  }
}

export async function inspectExecution(input: StartEnvelopeV3): Promise<ExecutionStatusV1> {
  const status = await inspectStart(input);
  if (status.kind !== "accepted") return status;
  const accepted = await readAcceptedOptional(input.work.sourceDir);
  const candidate = await readHandoffCandidate(input.work.sourceDir);
  if (accepted === null || candidate === null) return status;
  const proof = await proveStopped({ sourceDir: input.work.sourceDir, accepted });
  return proof === null ? status : { kind: "stopped", proof };
}
