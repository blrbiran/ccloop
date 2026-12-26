import { attachedCause, causeDetail, type RunFailureCauseV1 } from "../runtime/failureCause.js";
import { runSetupCommands, type SetupOutcome } from "./setupCommands.js";
import {testCrashPoint} from "../control/testCrashPoint.js";
import {canonicalHash} from "../control/protocol.js";
import {loadSavedResultRecovery,materializeSavedResult,boundSavedResultRuntime,assertSavedResultFence} from "../control/savedResultRecovery.js";
import {persistSavedResultMode,readSavedResultMode,hasSavedResultEntry,enterSavedResultVerification,assertSavedResultUnmodified,recoverSavedResultEntry,persistSavedResultCompletion,runSavedResultCheck,prepareSavedResultVerification,hasPreparedSavedResultProof} from "./verifySavedResult.js";
import type { MaterializedAgentConfigV1 } from "../agents/types.js";
import { captureExecutionFormatFailure, ExecutionFormatFailure, resolveCheckpointOriginalBase } from "./executionFormatFailure.js";
import { bindExhaustedCandidate, captureExhaustedCompletion } from "./exhaustedCompletion.js";
import {captureOmpWithoutFinal,bindOmpWithoutFinal} from "./ompWithoutFinal.js";
import { changedPathsSinceRunBase, exitOf, judgeRedCheck, recordCheckBase, type CheckOutcomeV1 } from "./intermittentChecks.js";
import { remainingTokens, minTokenCeiling, budgetAmountSchema, liveTokenThreshold, LIVE_TOKEN_STOP_REASON, type BudgetAmount, type TokenPolicy } from "../budget/tokenPolicy.js";
import { ceilingReachedAtBoundary, LIVE_CEILING_STOP_REASON, phaseCeilingThreshold, type LiveCeiling } from "../budget/liveCeiling.js";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  appendEvent,
  initializeRunFiles,
  OwnerTransferLockBusyError,
  OwnerTransferLockLivenessUndeterminedError,
  OwnerTransferLockUnattributableError,
  OwnerTransferPreconditionError,
  readOwnerRecord,
  writeAttemptArtifacts,
  writeBoundaryArtifacts,
  writeOwnerRecord,
  writeOwnerTransferArtifacts,
} from "../persistence/fileStore.js";
import { allowlistMisses, evaluatePathPolicy } from "../policy/pathPolicy.js";
import { foldAgentCommits, markStart, observeWorktree, readPatch } from "../workspace/worktreeTree.js";
import { evaluateRunBoundary, evaluateStopDecision } from "../stop/stopController.js";
import { retryFailedSessionDeletions } from "../runtime/codex/liveUsage.js";
import { isTerminalRunStatus, transitionRunState } from "../state/stateMachine.js";
import type { LoopContract } from "../contract/schema.js";
import { applyOwnerEpochTransfer, evaluateOwnership } from "../ownership/ownerController.js";
import { checkRunLease } from "./leaseGate.js";
import { startLeaseHeartbeat } from "./leaseHeartbeat.js";
import type { LeaseHeartbeat } from "./leaseHeartbeat.js";
// Package 2 / debt D-1, task S4: the run-state writer lives in its own module so that this one has
// no import of `writeRunState` to call. Pinned by tests/controller/ownedRunStateWriter.structure.test.ts.
import { createOwnedRunStateWriter } from "./ownedRunStateWriter.js";
import type { OwnedRunStateWriter } from "./ownedRunStateWriter.js";
import {
  RunHeartbeatStoppedError,
  RunLeaseLostError,
  RunLeaseUnverifiableError,
} from "../ownership/lease.js";
import type {
  AttemptContext,
  AttemptPlan,
  ExecutionRecovery,
  ExecutionResult,
  OwnerRecord,
  ReconciliationDraft,
  LastFailure,
  PriorFailure,
  ReconciliationRecord,
  RequiredCheckResult,
  RuntimeAdapter,
  UsageEvidence,
  VerificationResult,
} from "../runtime/types.js";
import { isPartialExecutionResult, observedTokensOf, type ExecuteAnswer, type SetupReport } from "../runtime/types.js";
import { operatorNoteGate } from "../runtime/operatorNote.js";
import { IDLE_CHARGE_LIMIT_MS, IdleLedger } from "../runtime/idleWatch.js";
import { buildProcessInstanceId } from "../runtime/processIdentity.js";
import type { FailureFingerprint, LastTrustedBoundary, LiveCeilingStopV1, RunState, StopDecision } from "../state/types.js";
import { cleanupAttemptWorkspace, createAttemptWorkspace, createExtraWorktree, extraWorktreePath, publishAttemptCommit, publishExtraAttemptCommit, registerAttemptRefNamespace, removeEmptyExtraDirs, type AttemptCommit } from "../workspace/worktreeManager.js";
import { materializeFirstWorkspace } from "../control/materialize.js";
import { captureTaskResult } from "../control/taskResults.js";
import type { StartEnvelopeV3, InputCheckpointV1 } from "../control/protocol.js";
import type { ModelUsageV1 } from "../control/usage.js";

export type { AttemptContext } from "../runtime/types.js";


type PhaseName = "plan" | "execute" | "verify";
type TerminalDecision = Exclude<StopDecision["kind"], "retryable">;

type PhaseOutcome<T> =
  | {
      timedOut: false;
      elapsedMs: number;
      result: T;
    }
  | {
      timedOut: true;
      elapsedMs: number;
      result?: T;
      abortedError?: unknown;
      /** Live token threshold (issue #225): the phase was stopped because its observed total passed the threshold. */
      budgetStop?: { observedTokens: number; liveCeiling?: LiveCeiling };
    };

const execFileAsync = promisify(execFile);

type RequiredChecksOutcome =
  | {
      passed: true;
      evidence: string[];
      // Ruling A (spec 2026-10-20-verifier-sees-checks-and-last-failure-design.md §4.1): raw streams for the verify prompt.
      results: RequiredCheckResult[];
      // Intermittent checks (Orca spec 2026-12-02 §8.C): present iff a check's first run was red and it was judged.
      checkOutcomes?: CheckOutcomeV1[];
    }
  | {
      passed: false;
      verification: VerificationResult;
    };

type ExecFileError = Error & {
  stdout?: string;
  stderr?: string;
  code?: number | string | null;
  signal?: string | null;
};

const BUDGET_EXHAUSTED_REASON = "runtime or token budget exhausted";

// §5.2 of the contention design: a busy owner-transfer lock is a transient condition (a
// contender's critical section is a handful of file writes), so it gets a short bounded retry.
// 3 attempts with the backoff preceding attempts 2 and 3 only, so 2 * 50ms = 100ms of waiting at
// worst — far below LEASE_TTL_MS (90_000ms, lease.ts, ~0.11% of it). This window
// runs inside the exclusive span added in a later task, holding off this process's own
// heartbeat affirms for its duration, so it must stay small. A CAS mismatch (a stale read, not a
// busy lock) is never retried here: see the instanceof check in the loop below.
export const OWNER_TRANSFER_LOCK_RETRY_ATTEMPTS = 3;
export const OWNER_TRANSFER_LOCK_RETRY_DELAY_MS = 50;

class PhaseExecutionError extends Error {
  readonly elapsedMs: number;
  // Orca handoff delivery C-3: tokens the failed phase was observed spending, or null (never 0).
  // *** ERRATUM (crash resume, 2026-10-02, Orca session ece96b67; ccloop spec 2026-10-02-crash-resume-and-orphan-reaping-design.md
  // §3.2) -- "never 0" no longer holds for one case: an error carrying neverStarted books 0 (the runner proved no claude
  // process existed in the call). Every other error is unchanged: observed tokens, or null. ***
  // *** ERRATUM (codex rate limit, 2026-10-13, Orca session 7f37d261; ccloop spec
  // 2026-10-13-codex-rate-limit-backoff-design.md §3.3) -- a second case books 0: an error carrying rateLimitedBeforeWork
  // (Codex rejected the call with HTTP 429 after turn.started and before any item; human ruling, observedTokensOf). ***
  readonly tokenUsage: number | null;
  readonly formatFailure: ExecutionFormatFailure | null;
  readonly ompFormatFailure: { observedTokens: number; normalization: {reason:string;diagnostic:unknown} } | null;
  /** Failure causes (spec 2026-10-21 §5 row 3): the cause the adapter attached, if any. */
  readonly attached: ReturnType<typeof attachedCause>;

  constructor(elapsedMs: number, error: unknown) {
    super(String(error));
    this.name = "PhaseExecutionError";
    this.elapsedMs = elapsedMs;
    this.tokenUsage = observedTokensOf(error);
    this.formatFailure = error instanceof ExecutionFormatFailure ? error : null;
    const omp = error as {observedTokens?:unknown;formatNormalization?:{reason?:unknown;diagnostic?:unknown}} | null;
    this.ompFormatFailure = error instanceof Error && error.message === "omp-result-invalid" && typeof omp?.observedTokens === "number" && omp.formatNormalization !== undefined
      && typeof omp.formatNormalization.reason === "string" ? {observedTokens:omp.observedTokens,normalization:omp.formatNormalization as {reason:string;diagnostic:unknown}} : null;
    this.attached = attachedCause(error);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

// §8.1: the two ways heartbeat.assertHeld() can refuse a side effect. Both abandon the
// attempt in place; they differ only in the stop reason they carry, because "someone else
// owns this run" and "this run's ownership could not be read" are not the same claim.
function isLeaseStopError(error: unknown): error is RunLeaseLostError | RunLeaseUnverifiableError {
  return error instanceof RunLeaseLostError || error instanceof RunLeaseUnverifiableError;
}

function buildRequiredCheckEvidence(
  command: string,
  status: "passed" | "failed",
  stdout: string,
  stderr: string,
  error?: ExecFileError,
): string {
  const details = ["command output", `required check ${status}: ${command}`];
  const trimmedStdout = stdout.trim();
  const trimmedStderr = stderr.trim();

  if (trimmedStdout) {
    details.push(`stdout=${trimmedStdout}`);
  }

  if (trimmedStderr) {
    details.push(`stderr=${trimmedStderr}`);
  }

  if (status === "failed") {
    if (error?.code !== undefined && error.code !== null) {
      details.push(`exit=${String(error.code)}`);
    } else if (error?.signal) {
      details.push(`signal=${error.signal}`);
    } else if (error?.message) {
      details.push(`error=${error.message}`);
    }
  }

  return details.join(" | ");
}

function getVerificationPrimaryTargetPaths(
  contract: LoopContract,
  plan: AttemptPlan | null,
  execution: ExecutionResult,
): string[] {
  if (execution.changedFiles.length > 0) {
    return execution.changedFiles;
  }

  if (plan !== null && plan.primaryTargetPaths.length > 0) {
    return plan.primaryTargetPaths;
  }

  return contract.context.targetPaths;
}

async function runRequiredChecks(
  requiredChecks: string[],
  worktreePath: string,
  primaryTargetPaths: string[],
  abortSignal?: AbortSignal,
  checkRunner?:(command:string,index:number)=>Promise<{stdout:string;stderr:string}>,
  // Ruling R, option (b) (spec 2026-10-20-verifier-sees-checks-and-last-failure-design.md §3): true only on the
  // lineage's first attempt outside saved-result recovery; every other path keeps today's terminal state.
  checkFailureRetryable = false,
  // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.4): an extra repository's checks are shown as `[<key>] <command>`;
  // the primary's carry no label, so their evidence bytes are as before.
  label = "",
  // Intermittent checks (Orca spec 2026-12-02 §8.C): present only under the contract's "rerun-v1"; it reads the change's
  // own paths from git. Absent, a red check is run once and reported exactly as before.
  changedPaths?: () => Promise<string[] | null>,
): Promise<RequiredChecksOutcome> {
  const evidence: string[] = [];
  const results: RequiredCheckResult[] = [];
  const checkOutcomes: CheckOutcomeV1[] = [];
  const runOnce = async (rawCommand: string) => {
    try {
      const { stdout, stderr } = await execFileAsync("sh", ["-c", rawCommand], { cwd: worktreePath, signal: abortSignal, maxBuffer: 10 * 1024 * 1024 });
      return { exit: "0", stdout, stderr };
    } catch (error) {
      if (isAbortError(error)) throw error;
      const execError = error as ExecFileError;
      return { exit: exitOf(execError), stdout: execError.stdout ?? "", stderr: execError.stderr ?? "" };
    }
  };

  for (const [checkIndex,rawCommand] of requiredChecks.entries()) {
    const command = `${label}${rawCommand}`;
    try {
      const { stdout, stderr } = checkRunner ? await checkRunner(rawCommand,checkIndex) : await execFileAsync("sh", ["-c", rawCommand], {
        cwd: worktreePath,
        signal: abortSignal,
        maxBuffer: 10 * 1024 * 1024,
      });
      evidence.push(buildRequiredCheckEvidence(command, "passed", stdout, stderr));
      results.push({ command, stdout, stderr });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }

      const execError = error as ExecFileError;
      const judged = changedPaths === undefined ? undefined
        : await judgeRedCheck(command, worktreePath, { exit: exitOf(execError), stdout: execError.stdout ?? "", stderr: execError.stderr ?? "" },
          () => runOnce(rawCommand), changedPaths);
      if (judged !== undefined) checkOutcomes.push(judged.outcome);
      if (judged?.green) {
        evidence.push(buildRequiredCheckEvidence(command, "passed", judged.green.stdout, judged.green.stderr), judged.line!);
        results.push({ command, stdout: judged.green.stdout, stderr: judged.green.stderr });
        continue;
      }
      return {
        passed: false,
        verification: {
          approved: false,
          rejectCategory: "required-check-failed",
          primaryTargetPaths,
          failingCommand: command,
          safeToRetry: checkFailureRetryable,
          evidence: [
            ...evidence,
            buildRequiredCheckEvidence(command, "failed", execError.stdout ?? "", execError.stderr ?? "", execError),
            ...(judged?.line ? [judged.line] : []),
          ],
          pauseSignals: [],
          stopSignals: [],
          // A required-check failure makes no provider call, so usage is a measured zero, not
          // the absent-usage `null` Orca reads as "unknown and can't settle the run".
          tokenUsage: 0,
          ...(checkOutcomes.length > 0 ? { checkOutcomes } : {}),
        },
      };
    }
  }

  return { passed: true, evidence, results, ...(checkOutcomes.length > 0 ? { checkOutcomes } : {}) };
}

function evidenceIncludes(evidence: string[], requirement: string): boolean {
  return evidence.some((entry) => entry.includes(requirement));
}

function enforceVerificationContract(contract: LoopContract, verification: VerificationResult): VerificationResult {
  if (!verification.approved) {
    return verification;
  }

  // rejectOn is a condition the verifier judges (it is in the verifier prompt); ccloop does not search evidence for
  // it. A substring cannot tell "occurred" from "mentioned" (spec 2026-10-01-rejecton-verifier-judgment-design.md).
  const missingEvidence = contract.verification.evidenceRequired.filter(
    (requiredEvidence) => !evidenceIncludes(verification.evidence, requiredEvidence),
  );

  if (missingEvidence.length === 0) {
    return verification;
  }

  return {
    ...verification,
    approved: false,
    rejectCategory: "missing-required-evidence",
    safeToRetry: false,
    evidence: [...verification.evidence, `missing required evidence: ${missingEvidence.join(", ")}`],
  };
}

async function runVerification(
  contract: LoopContract,
  adapter: RuntimeAdapter,
  context: AttemptContext,
  plan: AttemptPlan | null,
  execution: ExecutionResult,
  onStarted?: () => void,
  checkRunner?:(command:string,index:number)=>Promise<{stdout:string;stderr:string}>,
  beforeVerifier?:()=>Promise<void>,
  checkFailureRetryable = false,
  // Live notes (Orca follow-up G Part 5): taken only when an agent verifier is about to be called.
  takeLiveNotes?: () => Promise<{ liveNotes?: import("../runtime/types.js").LiveNote[] }>,
): Promise<VerificationResult> {
  onStarted?.();
  const primaryTargetPaths = getVerificationPrimaryTargetPaths(contract, plan, execution);
  const requiredChecks = await runRequiredChecks(
    contract.verification.requiredChecks,
    context.worktreePath,
    primaryTargetPaths,
    context.abortSignal,
    checkRunner,
    checkFailureRetryable,
    "",
    // Intermittent checks (Orca spec 2026-12-02 §8.C): the primary repository's checks, outside saved-result recovery
    // (whose checks run once each under its durable no-replay records).
    contract.verification.intermittentChecks === "rerun-v1" && checkRunner === undefined
      ? () => changedPathsSinceRunBase(context.runDir, context.worktreePath) : undefined,
  );
  const checkOutcomes = requiredChecks.passed ? requiredChecks.checkOutcomes : undefined;
  const ownOutcomes = checkOutcomes === undefined ? {} : { checkOutcomes };

  if (!requiredChecks.passed) {
    return requiredChecks.verification;
  }
  // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.4): then each extra repository's checks, in contract order,
  // with that repository's worktree as cwd; the first failure stops them as before.
  for (const extra of context.extraWorktrees ?? []) {
    const extraChecks = await runRequiredChecks(extra.requiredChecks, extra.worktreePath, primaryTargetPaths, context.abortSignal, undefined, checkFailureRetryable, `[${extra.key}] `);
    if (!extraChecks.passed) {
      return { ...extraChecks.verification, evidence: [...requiredChecks.evidence, ...extraChecks.verification.evidence], ...ownOutcomes };
    }
    requiredChecks.evidence.push(...extraChecks.evidence);
    requiredChecks.results.push(...extraChecks.results);
  }

  if (contract.verification.verifierType === "command") {
    return enforceVerificationContract(contract, {
      approved: true,
      rejectCategory: "",
      primaryTargetPaths,
      failingCommand: null,
      safeToRetry: false,
      evidence: requiredChecks.evidence,
      pauseSignals: [],
      stopSignals: [],
      // A command verifier makes no provider call, so usage is a measured zero, not the
      // absent-usage `null` Orca reads as "unknown and can't settle the run".
      tokenUsage: 0,
      ...ownOutcomes,
    });
  }

  await beforeVerifier?.();
  const notes = await takeLiveNotes?.() ?? {};
  // checkOutcomes is ccloop's own record of the checks it ran; an agent verifier's answer never supplies it.
  const { checkOutcomes: _notTheVerifiers, ...verification } = await adapter.verify({ ...context, requiredCheckResults: requiredChecks.results, ...notes });
  return enforceVerificationContract(contract, {
    ...verification,
    evidence: [...requiredChecks.evidence, ...verification.evidence],
    ...ownOutcomes,
  });
}

// Ruling B (spec 2026-10-20-verifier-sees-checks-and-last-failure-design.md §5.2(ii)): after a crash the rejection is no
// longer in memory, but its verify.json is on disk. The highest attempt whose rejected verification has the last recorded
// fingerprint wins; a missing, unreadable or non-matching file gives null and never fails the run.
async function readRejectionEvidence(runDir: string, state: RunState): Promise<string[] | null> {
  const last = state.recentFailures.at(-1);
  if (last === undefined) return null;
  const wanted = canonicalHash({ rejectCategory: last.rejectCategory, primaryTargetPaths: last.primaryTargetPaths, failingCommand: last.failingCommand });
  for (let attempt = state.attemptsUsed; attempt >= 1; attempt--) {
    try {
      const value = JSON.parse(await readFile(join(runDir, "attempts", String(attempt), "verify.json"), "utf8")) as Partial<VerificationResult>;
      const fingerprint = { rejectCategory: value.rejectCategory, primaryTargetPaths: value.primaryTargetPaths, failingCommand: value.failingCommand };
      if (value.approved === false && canonicalHash(fingerprint) === wanted
        && Array.isArray(value.evidence) && value.evidence.every((entry) => typeof entry === "string")) return value.evidence;
    } catch {
      // Unreadable or not JSON: treated as absent.
    }
  }
  return null;
}

/** #478 (Orca spec 2026-11-25-ceiling-stop-keeps-work-design.md §5.1): the one note a resumed, interrupted phase carries. */
export const CEILING_RESUME_NOTE = "The previous run of this phase stopped at the token ceiling before it finished. The worktree already holds its changes: review them and finish the phase; do not start over.";

function initialState(contract: LoopContract): RunState {
  return {
    status: "queued",
    currentAttempt: 0,
    attemptsUsed: 0,
    lastTransitionAt: new Date().toISOString(),
    waitingOnHuman: false,
    stopReason: null,
    budgetSnapshot: {
      attemptsRemaining: contract.executionPolicy.maxAttempts,
      timeRemainingMs: contract.executionPolicy.totalRuntimeBudgetMs,
      tokenBudgetRemaining: contract.executionPolicy.tokenBudget,
      ...(contract.executionPolicy.tokenBudget === null ? { tokenRemainingStatus: "unlimited" as const } : {}),
    },
    recentFailures: [],
  };
}

function buildAttemptContext(
  contract: LoopContract,
  state: RunState,
  runDir: string,
  attempt: number,
  worktreePath: string,
  abortSignal?: AbortSignal,
  plan?: AttemptPlan | null,
  execution?: ExecutionResult | null,
  hooks?: Pick<RunControlHooks, "phaseSignal" | "onProcessRegistered" | "taskResultInput">,
): AttemptContext {
  const combinedSignal =
    abortSignal === undefined
      ? hooks?.phaseSignal
      : hooks?.phaseSignal === undefined
        ? abortSignal
        : AbortSignal.any([abortSignal, hooks.phaseSignal]);
  return {
    contract,
    state,
    runDir,
    attempt,
    worktreePath,
    ...(hooks?.taskResultInput === undefined ? {} : { runId: hooks.taskResultInput.claim.runId }),
    abortSignal: combinedSignal,
    onProcessRegistered: hooks?.onProcessRegistered,
    ...(plan === undefined || plan === null ? {} : { plan }),
    ...(execution === undefined || execution === null ? {} : { execution }),
    ...extraWorktreeContext(worktreePath),
  };
}

/**
 * Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.2): the extra worktrees of the attempt whose primary worktree is
 * the key, registered when the attempt's worktrees are created and settled (published, removed) right after the primary,
 * by every publish/cleanup path below. Keyed by the primary worktree, the one handle every cleanup call site already holds,
 * as attemptRefNamespaces is keyed by the run directory. A single-repo attempt registers nothing, so nothing changes.
 */
type ExtraAttemptWorktree = { key: string; repoPath: string; worktreePath: string; startSha: string; targetPaths: string[];
  allowlistPaths: string[]; denylistPaths: string[]; requiredChecks: string[]; published?: boolean };
// Review I2: the commits published so far live on the entry, so a second (best-effort) pass after a thrown removal neither
// publishes an extra again nor loses the commits the first pass made.
type ExtraAttempt = { runDir: string; attempt: number; repoKey: string; extras: ExtraAttemptWorktree[]; commits: Record<string, AttemptCommit> };
const extraAttempts = new Map<string, ExtraAttempt>();

function extraAttemptOf(primaryWorktreePath: string): ExtraAttempt | undefined {
  return extraAttempts.get(resolve(primaryWorktreePath));
}

function extraWorktreeContext(primaryWorktreePath: string): Pick<AttemptContext, "extraWorktrees"> {
  const entry = extraAttemptOf(primaryWorktreePath);
  if (entry === undefined) return {};
  return { extraWorktrees: entry.extras.map(({ key, worktreePath, targetPaths, requiredChecks }) => ({ key, worktreePath, targetPaths, requiredChecks })) };
}

/** Spec §11.2: one worktree per extra repository, in contract order; a failure removes the ones already made and rethrows. */
async function createExtraAttemptWorktrees(contract: LoopContract, runDir: string, attempt: number, primaryWorktreePath: string, bases?: Record<string, string>): Promise<void> {
  const repos = contract.context.additionalRepos;
  if (repos === undefined) return;
  const extras: ExtraAttemptWorktree[] = [];
  try {
    for (const repo of repos) {
      const { worktreePath, startSha } = await createExtraWorktree(repo.repoPath, runDir, attempt, repo.key);
      extras.push({ key: repo.key, repoPath: repo.repoPath, worktreePath, startSha, targetPaths: repo.targetPaths,
        allowlistPaths: repo.allowlistPaths ?? repo.targetPaths, denylistPaths: repo.denylistPaths ?? [], requiredChecks: repo.requiredChecks ?? [] });
      // Review M8: the worktree starts at the repository's HEAD; when that is not the envelope's base for it, say so.
      const base = bases?.[repo.key];
      if (base !== undefined) {
        const resolved = await execFileAsync("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: repo.repoPath }).then((out) => out.stdout.trim(), () => null);
        if (resolved !== startSha) {
          await appendEvent(runDir, { type: "extra_repo_base_mismatch", at: new Date().toISOString(), detail: `${repo.key}: base ${base} is ${resolved ?? "unresolvable"}, worktree HEAD ${startSha}` });
        }
      }
    }
  } catch (error) {
    for (const made of extras) await cleanupAttemptWorkspace(made.repoPath, made.worktreePath).catch(() => undefined);
    await removeEmptyExtraDirs(runDir, attempt).catch(() => undefined);
    throw error;
  }
  extraAttempts.set(resolve(primaryWorktreePath), { runDir, attempt, repoKey: contract.context.repoKey!, extras, commits: {} });
}

/**
 * Spec §11.2: after the primary, every extra worktree is published (a failure is an event, as for the primary) and then
 * removed; run/attempts/<n>/commits.json (0600) lists every published commit, primary first; the empty
 * dirs/attempt-<n> and dirs/ go last (round 2, N4). With `throwOnRemoveFailure` a removal failure is thrown, as the
 * retry path's primary removal is; the extras not yet removed stay registered for the best-effort pass that follows.
 */
async function settleExtraWorktrees(primaryWorktreePath: string, primaryCommit: AttemptCommit | null, detail: string, throwOnRemoveFailure: boolean): Promise<void> {
  const entry = extraAttemptOf(primaryWorktreePath);
  if (entry === undefined) return;
  if (primaryCommit !== null && entry.commits[entry.repoKey] === undefined) entry.commits = { [entry.repoKey]: primaryCommit, ...entry.commits };
  const writeCommits = async (): Promise<void> => {
    const attemptDir = join(entry.runDir, "attempts", String(entry.attempt));
    await mkdir(attemptDir, { recursive: true });
    await writeFile(join(attemptDir, "commits.json"), JSON.stringify(entry.commits, null, 2), { mode: 0o600 });
  };
  for (const extra of [...entry.extras]) {
    if (extra.published !== true) {
      try {
        entry.commits[extra.key] = await publishExtraAttemptCommit(extra.worktreePath, entry.runDir, entry.attempt);
        extra.published = true;
      } catch (error) {
        await appendEvent(entry.runDir, { type: "attempt_commit_publish_failed", at: new Date().toISOString(), detail: `${detail}: ${extra.key}: ${String(error)}` });
      }
    }
    try {
      await cleanupAttemptWorkspace(extra.repoPath, extra.worktreePath);
      entry.extras.splice(entry.extras.indexOf(extra), 1);
    } catch (error) {
      if (throwOnRemoveFailure) {
        await writeCommits();
        throw error;
      }
      await appendEvent(entry.runDir, { type: "workspace_cleanup_failed", at: new Date().toISOString(), detail: `${detail}: ${extra.key}: ${String(error)}` });
    }
  }
  await writeCommits();
  extraAttempts.delete(resolve(primaryWorktreePath));
  await removeEmptyExtraDirs(entry.runDir, entry.attempt);
}

/**
 * Multi-repo runs (spec §11.2): crash resume's cleanup of residual extra worktrees, beside the untouched
 * cleanupResidualWorktrees: each <runDir>/dirs/attempt-<n>/<key> of the contract is published in its own repository, then
 * removed, then the empty directories go.
 */
export async function cleanupResidualExtraWorktrees(contract: LoopContract, runDir: string): Promise<void> {
  const repos = contract.context.additionalRepos;
  if (repos === undefined) return;
  let names: string[];
  try {
    names = await readdir(join(runDir, "dirs"));
  } catch {
    return;
  }
  const detail = "best-effort cleanup of residual extra worktree before resume";
  for (const name of names) {
    const match = /^attempt-([1-9][0-9]*)$/.exec(name);
    if (match === null) continue;
    const attempt = Number(match[1]);
    for (const repo of repos) {
      const worktreePath = extraWorktreePath(runDir, attempt, repo.key);
      try { await access(worktreePath); } catch { continue; }
      try {
        await publishExtraAttemptCommit(worktreePath, runDir, attempt);
      } catch (error) {
        await appendEvent(runDir, { type: "attempt_commit_publish_failed", at: new Date().toISOString(), detail: `${detail}: ${repo.key}: ${String(error)}` });
      }
      try {
        await cleanupAttemptWorkspace(repo.repoPath, worktreePath);
      } catch (error) {
        await appendEvent(runDir, { type: "workspace_cleanup_failed", at: new Date().toISOString(), detail: `${detail}: ${repo.key}: ${String(error)}` });
      }
    }
    await removeEmptyExtraDirs(runDir, attempt);
  }
}

async function appendTransitionEvent(runDir: string, state: RunState, type: string, detail: string): Promise<void> {
  await appendEvent(runDir, { type, at: state.lastTransitionAt, detail });
}

async function cleanupAttemptWorkspaceWithStatus(
  repoPath: string,
  worktreePath: string,
  runDir: string,
  detail: string,
  assertHeld:()=>Promise<void>=async()=>{throw Error("saved-result-lease-unavailable");},
): Promise<ExecutionRecovery["cleanupStatus"]> {
  // Publishing has to happen before removal — after `git worktree remove` the
  // commit has no ref and no worktree, and there is nothing left to publish.
  // It is deliberately not fatal: eleven of the twelve call sites reach here
  // on an error path where the worktree must come off regardless, so a failed
  // publish is recorded as an event and the removal proceeds. The event is
  // what keeps this from being a swallow: a missing ref with no event would be
  // indistinguishable from an attempt that was never run.
  //
  // A success records nothing. The ref is the artifact, so an event saying the
  // ref exists would only repeat what `git for-each-ref refs/ccloop/<run-id>/`
  // already answers — and every event on this path lands in events.jsonl,
  // whose exact sequence seventeen existing criteria pin. Only the failure is
  // unobservable without an event, and only the failure gets one.
  let primaryCommit: AttemptCommit | null = null;
  try {
    primaryCommit = await publishAttemptCommit(worktreePath);
    if (primaryCommit !== null) {
      await bindExhaustedCandidate(runDir, primaryCommit).catch(() => undefined);
      await bindOmpWithoutFinal(runDir,primaryCommit,assertHeld);
    }
  } catch (error) {
    await appendEvent(runDir, {
      type: "attempt_commit_publish_failed",
      at: new Date().toISOString(),
      detail: `${detail}: ${String(error)}`,
    });
  }

  let status: ExecutionRecovery["cleanupStatus"];
  try {
    await cleanupAttemptWorkspace(repoPath, worktreePath);
    status = "removed";
  } catch (error) {
    await appendEvent(runDir, {
      type: "workspace_cleanup_failed",
      at: new Date().toISOString(),
      detail: `${detail}: ${String(error)}`,
    });
    status = "retained";
  }
  // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.2): the extra worktrees, after the primary; nothing otherwise.
  await settleExtraWorktrees(worktreePath, primaryCommit, detail, false);
  return status;
}

/**
 * The retry path needs a removal failure to stay fatal — it turns the run into
 * `failed` — so it cannot use the best-effort wrapper. It still needs the
 * publish, though, and routing it through here rather than calling
 * cleanupAttemptWorkspace directly is what keeps "publish precedes every
 * removal" true of all twelve call sites instead of eleven of them.
 *
 * Like the with-status path, a success records nothing: the ref is the
 * artifact, and every event here would land in an events.jsonl whose exact
 * sequence existing criteria pin.
 */
async function cleanupAttemptWorkspaceOrThrow(
  repoPath: string,
  worktreePath: string,
  runDir: string,
  detail: string,
  assertHeld:()=>Promise<void>=async()=>{throw Error("saved-result-lease-unavailable");},
): Promise<void> {
  let primaryCommit: AttemptCommit | null = null;
  try {
    primaryCommit = await publishAttemptCommit(worktreePath);
    if (primaryCommit !== null) {
      await bindExhaustedCandidate(runDir, primaryCommit).catch(() => undefined);
      await bindOmpWithoutFinal(runDir,primaryCommit,assertHeld);
    }
  } catch (error) {
    await appendEvent(runDir, {
      type: "attempt_commit_publish_failed",
      at: new Date().toISOString(),
      detail: `${detail}: ${String(error)}`,
    });
  }

  await cleanupAttemptWorkspace(repoPath, worktreePath);
  // Multi-repo runs (spec §11.2): the extra worktrees, after the primary; a removal failure stays fatal here too.
  await settleExtraWorktrees(worktreePath, primaryCommit, detail, true);
}

export async function cleanupAttemptWorkspaceBestEffort(
  repoPath: string,
  worktreePath: string,
  runDir: string,
  detail: string,
  assertHeld?:()=>Promise<void>,
): Promise<void> {
  await cleanupAttemptWorkspaceWithStatus(repoPath, worktreePath, runDir, detail,assertHeld);
}

function getMatchedStopSignal(contract: LoopContract, stopSignals: string[]): string | null {
  return stopSignals.find((signal) => contract.escalationAndExit.stopOn.includes(signal)) ?? null;
}

function consumeAttemptBudget(state: RunState, contract: LoopContract, attempt: number): RunState {
  return {
    ...state,
    currentAttempt: attempt,
    attemptsUsed: attempt,
    budgetSnapshot: {
      ...state.budgetSnapshot,
      attemptsRemaining: Math.max(contract.executionPolicy.maxAttempts - attempt, 0),
    },
  };
}

function getTokenUsage(tokenUsage: number | undefined): number {
  return tokenUsage ?? 0;
}

function applyPhaseUsage(state: RunState, elapsedMs: number, tokenUsage: number | undefined): RunState {
  return {
    ...state,
    budgetSnapshot: {
      ...state.budgetSnapshot,
      timeRemainingMs: Math.max(state.budgetSnapshot.timeRemainingMs - elapsedMs, 0),
      tokenBudgetRemaining: remainingTokens(state.budgetSnapshot.tokenBudgetRemaining, getTokenUsage(tokenUsage)),
      ...(state.budgetSnapshot.tokenRemainingStatus === undefined ? {} : {
        tokenRemainingStatus: tokenUsage === undefined ? "unknown" as const : state.budgetSnapshot.tokenRemainingStatus,
      }),
    },
  };
}

function hasBudgetExceeded(state: RunState): boolean {
  return state.budgetSnapshot.timeRemainingMs === 0 || state.budgetSnapshot.tokenBudgetRemaining === 0;
}

/**
 * Live token threshold (issue #225): what a phase stopped at the threshold books -- the larger of ccloop's live observation
 * and the adapter's own after the stop, both lower bounds. It passed the threshold, which is above the remainder, so booking
 * it leaves no token budget and the run ends exhausted (budget) as at a phase boundary. undefined for any other outcome.
 */
function budgetStopTokens(outcome: PhaseOutcome<{ tokenUsage?: number } | null>): number | undefined {
  if (!outcome.timedOut || outcome.budgetStop === undefined) return undefined;
  const reported = outcome.result?.tokenUsage ?? (outcome.abortedError instanceof PhaseExecutionError ? outcome.abortedError.tokenUsage : null) ?? 0;
  return Math.max(outcome.budgetStop.observedTokens, reported);
}

function getPhaseTimeoutReason(phase: PhaseName, timeoutMs: number): string {
  return `${phase} phase exceeded per-attempt timeout of ${timeoutMs}ms`;
}

/**
 * Tester #369 (Orca issue): how often a phase with a live ceiling re-evaluates it without a usage observation. Orca's
 * abandon lowers the ceiling to the observed total; a provider that has gone silent emits nothing, so evaluating only in
 * onObservedUsage left the stop to the idle watchdog (10 minutes) or the phase timeout.
 */
const LIVE_CEILING_TICK_MS = 1_000;

function getPhaseTimeoutMs(contract: LoopContract, state: RunState): number {
  return Math.min(contract.executionPolicy.perAttemptTimeoutMs, state.budgetSnapshot.timeRemainingMs);
}

function isCodexSkillFailure(error: unknown): boolean {
  // PhaseExecutionError retains String(originalError), including its "Error: " prefix.
  // Codex phase isolation spec 2026-10-18 §3.5: a phase refused before spawn (codex-phase-isolation-*) is final the same way.
  // ERRATUM (#225/#297): a private Codex session cleanup failure also overrides a timeout or budget stop.
  return error instanceof Error && /^(?:Error: )*codex-(?:skills|phase-isolation|session-delete)-/.test(error.message);
}

/**
 * Per-contract tool rules (spec 2026-10-22 §4): an attempt that ran a command outside the contract's tool rules ends the
 * run `failed` with that cause -- also when the phase was stopped by its timeout or a handoff -- because the command
 * already ran outside the declared boundary; no further attempt, no in-run continuation.
 */
function isToolRuleViolation(error: unknown): boolean {
  return error instanceof PhaseExecutionError && error.attached?.classification.cause === "tool-rule-violated";
}

/**
 * Every `elapsedMs` this returns, and a PhaseExecutionError's, is the time the phase is charged: its wall clock less the idle
 * its agent processes recorded in the phase's ledger (Orca issue #262: the time budget counts only the time the agent was
 * working; IdleLedger in runtime/idleWatch.ts says what is idle). An operation that runs no watched agent process records no
 * idle and is charged its wall clock, as before.
 */
async function runPhaseWithTimeout<T>(
  timeoutMs: number,
  operation: (abortSignal: AbortSignal, onObservedUsage: (tokens: number) => void, idleLedger: IdleLedger) => Promise<T>,
  options?: { awaitAbortedResult?: boolean; liveTokenThreshold?: number | null; liveCeiling?: { current(): LiveCeiling; runTokensBeforePhase: number } },
): Promise<PhaseOutcome<T>> {
  const startedAtMs = Date.now();

  if (timeoutMs <= 0) {
    return { timedOut: true, elapsedMs: 0 };
  }

  const idleLedger = new IdleLedger(IDLE_CHARGE_LIMIT_MS);
  // The wall-clock figure a branch below would have charged, less the idle recorded so far.
  const working = (wallMs: number): number => Math.max(wallMs - idleLedger.idleMs(), 0);

  const abortController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Live token threshold (issue #225, ruling R4): the adapter's running observed total; past the threshold the phase is
  // stopped through the same abort a timeout uses, with a reason the adapter can recognise.
  const threshold = options?.liveTokenThreshold ?? null;
  let observedTokens = 0;
  // The ceiling the stop was decided against. Orca may raise the live one while the agent is still going down; a stop that
  // recorded the raised value would name a ceiling the run never reached.
  let stoppedAtCeiling: LiveCeiling | undefined;
  let stopForBudget: () => void = () => undefined;
  const budgetStop = new Promise<{ kind: "budget" }>((resolve) => { stopForBudget = () => resolve({ kind: "budget" }); });
  const onObservedUsage = (tokens: number): void => {
    if (!Number.isSafeInteger(tokens) || tokens <= observedTokens) return;
    observedTokens = tokens;
    if (threshold !== null && tokens > threshold && !abortController.signal.aborted) {
      abortController.abort(LIVE_TOKEN_STOP_REASON);
      stopForBudget();
    }
    // Live token ceiling (Orca tester follow-up G part 2): re-evaluated on every observation, so a ceiling Orca raised while
    // the phase streams lets it go on; reaching it stops the phase through the same abort as the threshold above.
    stopAtCeiling();
  };
  const stopAtCeiling = (): void => {
    if (options?.liveCeiling === undefined || abortController.signal.aborted) return;
    const ceiling = options.liveCeiling.current();
    if (observedTokens < phaseCeilingThreshold(options.liveCeiling.runTokensBeforePhase, ceiling)) return;
    stoppedAtCeiling = ceiling;
    abortController.abort(LIVE_TOKEN_STOP_REASON);
    stopForBudget();
  };
  const operationPromise = operation(abortController.signal, onObservedUsage, idleLedger).catch((error: unknown) => {
    throw new PhaseExecutionError(working(Date.now() - startedAtMs), error);
  });
  // Tester #369: the ceiling is the same predicate as above, evaluated on a tick as well, so a ceiling Orca lowered while
  // the phase emits nothing still stops it within about a second. It never aborts without a configured ceiling.
  const ceilingTimer = options?.liveCeiling === undefined ? undefined : setInterval(stopAtCeiling, LIVE_CEILING_TICK_MS);

  try {
    const outcome = await Promise.race([
      operationPromise.then((result) => ({ kind: "result" as const, result })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => {
          abortController.abort();
          resolve({ kind: "timeout" });
        }, timeoutMs);
      }),
      budgetStop,
    ]);
    const elapsedMs = Math.max(Date.now() - startedAtMs, 0);

    if (outcome.kind === "budget") {
      // Awaited, so the agent's process is gone before the worktree is touched and its own observation is read. Charged
      // the time it actually ran: unlike a timeout, a budget stop did not use up its window.
      try {
        const result = await operationPromise;
        return { timedOut: true, elapsedMs: working(Date.now() - startedAtMs), result, budgetStop: { observedTokens, ...(stoppedAtCeiling === undefined ? {} : { liveCeiling: stoppedAtCeiling }) } };
      } catch (error) {
        if (isCodexSkillFailure(error)) throw error;
        return { timedOut: true, elapsedMs: working(Date.now() - startedAtMs), abortedError: error, budgetStop: { observedTokens, ...(stoppedAtCeiling === undefined ? {} : { liveCeiling: stoppedAtCeiling }) } };
      }
    }

    if (outcome.kind === "timeout") {
      // A phase that reached its timeout consumed at least the window it was granted, so that
      // window — not the measured elapsed — is the floor on what it is charged. getPhaseTimeoutMs
      // derives timeoutMs from min(perAttemptTimeoutMs, timeRemainingMs), so when the budget is
      // the smaller operand this keeps hasBudgetExceeded's `timeRemainingMs === 0` a consequence
      // of the timeout firing rather than of two clock reads happening to span the full window.
      // When perAttemptTimeoutMs is STRICTLY the smaller operand the floor sits below the
      // remaining budget and nothing is forced to exhaust. When the two are EQUAL the floor
      // equals the remaining budget and exhaustion is forced — which is the right answer (a
      // phase granted exactly the rest of the budget, that then timed out, has spent it), but
      // it is forced, so do not read the previous sentence as covering that case. A minority of
      // this file's integration suite is configured that way — ten of its 49 tests set
      // perAttemptTimeoutMs equal to totalRuntimeBudgetMs, measured 2026-08-01. That ratio rots
      // whenever a test is added; re-derive it rather than quoting it:
      //   grep -c "perAttemptTimeoutMs: 20,$" tests/controller/runLoop.integration.test.ts
      // counts 13, of which the three that leave totalRuntimeBudgetMs at its 5000ms default are
      // NOT the equal case.
      //
      // One contract-visible consequence, on the execute phase only: getExecutionFailureBoundary
      // branches on timeRemainingMs === 0, so a budget-capped execute timeout that recovers no
      // result now persists failureBoundary "runtime_exhausted" where a clock read that fell
      // short would have persisted "timeout". The new value is the accurate one.
      //
      // timeoutMs > 0 here (the <= 0 case returned above), so this floor also subsumes the
      // non-negative clamp it replaces.
      if (!options?.awaitAbortedResult) {
        void operationPromise.catch(() => undefined);
        return { timedOut: true, elapsedMs: working(Math.max(elapsedMs, timeoutMs)) };
      }

      try {
        const result = await operationPromise;
        const timedOutElapsedMs = working(Math.max(Date.now() - startedAtMs, timeoutMs));
        return { timedOut: true, elapsedMs: timedOutElapsedMs, result };
      } catch (error) {
        // H6 cleanup/setup failure is a failed phase, even when timeout initiated the abort.
        if (isCodexSkillFailure(error)) throw error;
        const timedOutElapsedMs = working(Math.max(Date.now() - startedAtMs, timeoutMs));
        return { timedOut: true, elapsedMs: timedOutElapsedMs, abortedError: error };
      }
    }

    return { timedOut: false, elapsedMs: working(elapsedMs), result: outcome.result };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (ceilingTimer !== undefined) {
      clearInterval(ceilingTimer);
    }
  }
}

const joined = (...lists: readonly (readonly string[])[]): string[] => [...new Set(lists.flat())].sort();
const DENYLISTED_PATCH = "[ccloop: a denylisted path changed; the patch is not recorded]\n";

/**
 * The agent's answer with what git shows it changed (spec 2026-12-26-observed-execution-design.md §2.2); null when git
 * cannot read the worktree, never an empty change. A result continued from storage keeps the patch and the paths it had.
 */
async function withObservedChanges(answer: ExecuteAnswer & Partial<Pick<ExecutionResult, "changedFiles" | "diffPatch">>, stored: boolean,
  worktreePath: string, startHead: string, denylistPaths: string[]): Promise<ExecutionResult | null> {
  const seen = await observeWorktree(worktreePath, startHead);
  if (seen === null) return null;
  const denied = evaluatePathPolicy({ changedFiles: seen.changedPaths, allowlistPaths: [], denylistPaths, maxFilesTouched: Number.MAX_SAFE_INTEGER }).humanGateHit;
  // Added to the answer itself: a spread would drop its failureCause, which is not enumerable, and run a report's getters.
  return Object.assign(answer, {
    changedFiles: stored ? joined(answer.changedFiles ?? [], seen.changedPaths) : seen.changedPaths,
    diffPatch: denied ? DENYLISTED_PATCH : stored && answer.diffPatch ? answer.diffPatch : await readPatch(worktreePath, startHead, seen.tree),
  }) as ExecutionResult;
}

/**
 * The path policy for an attempt's changes. Every path is ccloop's observation (observeWorktree): the
 * caller gives the primary's, and the extra worktrees (spec §11.3) are observed here (written to run/attempts/<n>/dirs.json for collect) against its own
 * lists; a moved HEAD or an unobservable worktree is a human gate; maxFilesTouched counts every repository.
 */
type PathPolicyMiss = { repoKey: string | null; path: string };
type PathVerdict = ReturnType<typeof evaluatePathPolicy> & { pathPolicyMisses?: PathPolicyMiss[] };
const UNOBSERVABLE = { allowed: false, humanGateHit: true, reason: "diff unobservable" };
type PathScope = { repoKey: string | null; changedFiles: string[]; allowlistPaths: string[]; denylistPaths: string[] };
const plainPath = (path: string) => !path.startsWith("/") && !path.includes("*") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const withPathEvidence = (state: RunState, verdict: PathVerdict): RunState => verdict.pathPolicyMisses === undefined
  ? state : { ...state, pathPolicyMisses: verdict.pathPolicyMisses };

/** Optional authority evidence, never a truncated or mixed-priority description of changed paths. */
function withObservedMisses(verdict: ReturnType<typeof evaluatePathPolicy>, observedScopes: PathScope[], maxFilesTouched: number): PathVerdict {
  if (!verdict.reason?.startsWith("allowlist miss: ")) return verdict;
  if (observedScopes.reduce((count, scope) => count + scope.changedFiles.length, 0) > maxFilesTouched) return verdict;
  if (observedScopes.some((scope) => evaluatePathPolicy({ changedFiles: scope.changedFiles, allowlistPaths: [],
    denylistPaths: scope.denylistPaths, maxFilesTouched: Number.MAX_SAFE_INTEGER }).humanGateHit)) return verdict;
  const misses = observedScopes.flatMap((scope) => allowlistMisses(scope.changedFiles, scope.allowlistPaths)
    .map((path) => ({ repoKey: scope.repoKey, path })));
  const first = verdict.reason.slice("allowlist miss: ".length);
  if (!misses.some(({ repoKey, path }) => (repoKey === null ? path : `${repoKey}:${path}`) === first)) return verdict;
  if (misses.length === 0 || misses.length > 128 || misses.some(({ repoKey, path }) => !plainPath(path)
    || Buffer.byteLength(path, "utf8") > 4096 || (repoKey !== null && Buffer.byteLength(repoKey, "utf8") > 128))) return verdict;
  return { ...verdict, pathPolicyMisses: misses };
}

/** `changedCount` counts every repository of the attempt. */
async function judgeAttemptPaths(contract: LoopContract, primaryWorktreePath: string | null, changedFiles: string[]): Promise<PathVerdict & { changedCount: number }> {
  const policy = { allowlistPaths: contract.safetyPolicy.allowlistPaths, denylistPaths: contract.safetyPolicy.denylistPaths };
  const entry = primaryWorktreePath === null ? undefined : extraAttemptOf(primaryWorktreePath);
  const maxFilesTouched = contract.safetyPolicy.maxFilesTouched;
  if (entry === undefined) return { ...withObservedMisses(evaluatePathPolicy({ changedFiles, ...policy, maxFilesTouched }),
    [{ repoKey: null, changedFiles, ...policy }], maxFilesTouched), changedCount: changedFiles.length };
  const observed = await Promise.all(entry.extras.map(async (extra) => ({ extra, observation: await observeWorktree(extra.worktreePath, extra.startSha) })));
  const attemptDir = join(entry.runDir, "attempts", String(entry.attempt));
  await mkdir(attemptDir, { recursive: true });
  await writeFile(join(attemptDir, "dirs.json"), JSON.stringify(observed.map(({ extra, observation }) => ({ key: extra.key, changedPaths: observation?.changedPaths ?? [] })), null, 2), { mode: 0o600 });
  const changedCount = changedFiles.length + observed.reduce((sum, { observation }) => sum + (observation?.changedPaths.length ?? 0), 0);
  const gate = (reason: string) => ({ allowed: false, humanGateHit: true, reason });
  const judged = (): PathVerdict => {
    for (const { extra, observation } of observed) {
      if (observation === null) return gate(`diff unobservable: ${extra.key}`);
      if (observation.headMoved) return gate(`extra-repo-head-moved: ${extra.key}`);
    }
    if (changedCount > maxFilesTouched) return gate(`max files exceeded: ${changedCount}`);
    const scopes: PathScope[] = [{ repoKey: null, changedFiles, ...policy }, ...observed.map(({ extra, observation }) => ({
      repoKey: extra.key, changedFiles: observation!.changedPaths, allowlistPaths: extra.allowlistPaths, denylistPaths: extra.denylistPaths,
    }))];
    const primary = evaluatePathPolicy({ changedFiles, ...policy, maxFilesTouched: Number.MAX_SAFE_INTEGER });
    if (primary.humanGateHit) return withObservedMisses(primary, scopes, maxFilesTouched);
    for (const { extra, observation } of observed) {
      const result = evaluatePathPolicy({ changedFiles: observation!.changedPaths, allowlistPaths: extra.allowlistPaths, denylistPaths: extra.denylistPaths, maxFilesTouched: Number.MAX_SAFE_INTEGER });
      if (result.humanGateHit) return withObservedMisses(gate((result.reason ?? "").replace(/^(allowlist miss|denylist match): /, `$1: ${extra.key}:`)), scopes, maxFilesTouched);
    }
    return primary;
  };
  return { ...judged(), changedCount };
}

function getExecutionFailureBoundary(state: RunState): ExecutionRecovery["failureBoundary"] {
  if (state.budgetSnapshot.tokenBudgetRemaining === 0) {
    return "token_exhausted";
  }

  if (state.budgetSnapshot.timeRemainingMs === 0) {
    return "runtime_exhausted";
  }

  return "timeout";
}

function buildExecutionRecovery(
  execution: ExecutionResult | null,
  changedPathsObserved: string[] | null,
  failureBoundary: ExecutionRecovery["failureBoundary"],
  cleanupStatus: ExecutionRecovery["cleanupStatus"],
): ExecutionRecovery {
  return {
    executeEntered: true,
    worktreeDiffObserved:
      execution === null ? (changedPathsObserved === null ? "unknown" : changedPathsObserved.length > 0) : execution.changedFiles.length > 0,
    diffPatchCaptured: execution?.diffPatch !== undefined,
    stdoutStderrLogCaptured: execution?.stdoutStderrLog !== undefined,
    changedPathsObserved,
    captureStatus: execution === null ? (changedPathsObserved === null ? "failed" : "partial") : "complete",
    cleanupStatus,
    failureBoundary,
  };
}

type BoundaryEvidence = {
  continuitySuspicion: string[];
  conflictingEvidence: string[];
  currentProcessStillTrusted: boolean;
  supportingContinuityEvidence: string[];
  lastTrustedBoundary: LastTrustedBoundary;
  continuityObservationComplete: boolean;
};

function buildBoundaryEvidence(executionRecovery: ExecutionRecovery | null): BoundaryEvidence {
  if (executionRecovery === null) {
    return {
      // GATE-A fix wave 2: this empty list — not any literal at the evaluateRunBoundary call site —
      // is what keeps runLoopFromState's non-timeout `execution === null` branch off
      // `stale_candidate`, and that is the whole proof behind the "provably dead" note on the
      // `onReconciliationWriteAbandoned` argument forwarded from there. Making it non-empty
      // re-activates that argument without touching the warned line — read that comment first.
      continuitySuspicion: [],
      conflictingEvidence: [],
      currentProcessStillTrusted: false,
      supportingContinuityEvidence: [],
      lastTrustedBoundary: "execute",
      continuityObservationComplete: false,
    };
  }

  if (executionRecovery.changedPathsObserved !== null && executionRecovery.changedPathsObserved.length > 0) {
    const changedPathsSummary = executionRecovery.changedPathsObserved.join(", ");
    const changedPathsEvidence = `changed paths observed after interrupted execute: ${changedPathsSummary}`;
    return {
      continuitySuspicion: [`interrupted execute left changed paths in the attempt worktree: ${changedPathsSummary}`],
      conflictingEvidence: [
        changedPathsEvidence,
        `execution recovery captured ${executionRecovery.failureBoundary}`,
      ],
      currentProcessStillTrusted: false,
      supportingContinuityEvidence: [changedPathsEvidence],
      lastTrustedBoundary: "execute",
      continuityObservationComplete: true,
    };
  }

  if (executionRecovery.worktreeDiffObserved === true) {
    const worktreeDiffEvidence = "worktree differences observed after interrupted execute";
    return {
      continuitySuspicion: ["interrupted execute left worktree differences in the attempt worktree"],
      conflictingEvidence: [
        worktreeDiffEvidence,
        `execution recovery captured ${executionRecovery.failureBoundary}`,
      ],
      currentProcessStillTrusted: false,
      supportingContinuityEvidence: [worktreeDiffEvidence],
      lastTrustedBoundary: "execute",
      continuityObservationComplete: true,
    };
  }

  if (executionRecovery.changedPathsObserved === null) {
    return {
      continuitySuspicion: ["interrupted execute could not be mechanically reconciled because changed-path observation failed"],
      conflictingEvidence: ["changed-path observation failed after interrupted execute"],
      currentProcessStillTrusted: false,
      supportingContinuityEvidence: [],
      lastTrustedBoundary: "unknown",
      continuityObservationComplete: false,
    };
  }

  return {
    continuitySuspicion: ["interrupted execute exhausted without changed paths or continuity evidence"],
    conflictingEvidence: [],
    currentProcessStillTrusted: false,
    supportingContinuityEvidence: [],
    lastTrustedBoundary: "execute",
    continuityObservationComplete: true,
  };
}

function derivePersistedOwnerStillSupported(ownerRecord: OwnerRecord): boolean {
  return ownerRecord.ownerStatus === "current" && ownerRecord.supersededByEpoch === null;
}

function buildInitialOwnerRecord(contract: LoopContract, state: RunState): OwnerRecord {
  return {
    runId: contract.objective.taskId,
    logicalSessionId: `${contract.objective.taskId}:${state.lastTransitionAt}`,
    currentOwnerEpoch: 1,
    currentProcessInstanceId: buildProcessInstanceId(),
    lastAffirmedAt: state.lastTransitionAt,
    ownerStatus: "current",
    supersededByEpoch: null,
    leaseAffirmedAt: null,
  };
}

function buildTakeoverReason(allowed: boolean): string {
  return allowed
    ? "strict owner-loss conditions satisfied; continuation still requires a later transfer step"
    : "deny-by-default until strict owner-loss and transfer conditions are fully met";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function persistOwnerTransfer(
  runDir: string,
  expectedOwnerRecord: OwnerRecord,
  nextProcessInstanceId: string,
  at: string,
  reason: string,
  reconciliationDraft: ReconciliationDraft,
): Promise<{ ownerRecord: OwnerRecord; eligibleForContinuation: true }> {
  const transfer = applyOwnerEpochTransfer(expectedOwnerRecord, nextProcessInstanceId, at, reason);
  // §4.3: the ONLY place the draft's missing field gets filled in, and only from
  // applyOwnerEpochTransfer's own output above — never a second, independently-computed `+ 1`.
  const reconciliationRecord: ReconciliationRecord = {
    ...reconciliationDraft,
    newOwnerEpoch: transfer.transferRecord.newOwnerEpoch,
  };

  // Bounded retry, lock-busy only. A CAS mismatch (OwnerTransferPreconditionError) is rethrown
  // immediately on the first attempt: retrying it would re-run the CAS against evidence this
  // transfer never evaluated, which is a new ownership decision wearing an old one's
  // justification (§5.2). Only OwnerTransferLockBusyError is retried, and only up to the bound.
  for (let attempt = 0; attempt < OWNER_TRANSFER_LOCK_RETRY_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await delay(OWNER_TRANSFER_LOCK_RETRY_DELAY_MS);
    }

    try {
      await writeOwnerTransferArtifacts(
        runDir,
        expectedOwnerRecord,
        transfer.nextOwnerRecord,
        transfer.transferRecord,
        reconciliationRecord,
      );
      break;
    } catch (error) {
      const isLastAttempt = attempt === OWNER_TRANSFER_LOCK_RETRY_ATTEMPTS - 1;
      // Human ruling 106 (I-3(b)) re-decided this site and deliberately left it unchanged: an
      // OwnerTransferLockUnattributableError is not an OwnerTransferLockBusyError, so it is thrown
      // on the first attempt rather than retried to the bound. Retrying a lock nothing will ever
      // release buys nothing but delay. It is caught and contained at the persistOwnerTransfer call
      // site, not left to escape.
      // *** ERRATUM (ls lock visibility, HUMAN RULING 133) -- the paragraph above is kept verbatim
      // and still describes OwnerTransferLockUnattributableError exactly: that class still takes
      // the first-attempt arm, because a lock nobody can attribute really will never be released.
      // It no longer describes every non-Busy lock error. A holder whose liveness cannot be
      // determined is usually another user's LIVE process, and its lock clears when that process
      // exits -- so this gate admits that class alongside Busy. The retry behaviour those three
      // cells get today is therefore unchanged; it is the gate that had to move to keep it. ***
      if (
        !(error instanceof OwnerTransferLockBusyError
          || error instanceof OwnerTransferLockLivenessUndeterminedError)
        || isLastAttempt
      ) {
        throw error;
      }
    }
  }

  // appendEvent runs exactly once, reached only after writeOwnerTransferArtifacts above
  // succeeded — never inside the retry loop, so a retry that eventually succeeds cannot emit
  // this event more than once.
  await appendEvent(runDir, {
    type: "owner_epoch_transferred",
    at,
    detail: `owner epoch ${transfer.transferRecord.priorOwnerEpoch} superseded by ${transfer.transferRecord.newOwnerEpoch}`,
  });
  return {
    ownerRecord: transfer.nextOwnerRecord,
    eligibleForContinuation: true,
  };
}

async function writeCompletedAttemptArtifacts(
  runDir: string,
  attempt: number,
  plan: AttemptPlan | null,
  execution: ExecutionResult | null,
  verification?: VerificationResult,
): Promise<void> {
  if (plan === null) {
    return;
  }

  await writeAttemptArtifacts(runDir, attempt, {
    plan,
    execution: execution ?? undefined,
    verify: verification,
    diffPatch: execution?.diffPatch,
    stdoutStderrLog: execution?.stdoutStderrLog,
  });
}

/**
 * M3 (ls lock visibility progress §12.2; Orca backlog #14, human-authorized 2026-09-29, Orca session 2724716d): lock
 * errors the transfer path below has already recorded as `owner_transfer_contended`. When the re-read after that
 * abandonment meets the same lock during recovery, its error escapes to the attempt's outer catch, which still
 * contains it exactly as before but does not record the one lock twice.
 */
const recordedContentions = new WeakSet<object>();

async function persistBoundaryAnalysis(
  runDir: string,
  state: RunState,
  // §6.1: guards the two side effects below — readOwnerRecord's recovery-on-read (via the
  // entry guard immediately below) and the boundary/reconciliation artifact write (via the
  // guard just before it) — in addition to letting a transfer this function performs ITSELF
  // be adopted; see the adopt call further down.
  heartbeat: LeaseHeartbeat,
  executionRecovery?: ExecutionRecovery,
  // A8: pure pass-through to writeBoundaryArtifacts, with no catch of its own — a throw from
  // the callback is a programming error and belongs to whoever supplied it.
  onReconciliationWriteAbandoned?: (detail: string) => void,
): Promise<void> {
  // Task 5 / §5.4 / §12 requirement 6: precedes EVERYTHING, including readOwnerRecord just
  // below (inside the exclusive span), because readOwnerRecord runs
  // recoverInterruptedOwnerTransfer (fileStore.ts) — a write that finalizes any interrupted
  // owner transfer it finds staged. A superseded process must not perform that recovery on a
  // run it no longer owns. Placed before the healthy early return just below on purpose:
  // moving it after would look like a free optimization but would let a superseded process
  // evaluate a boundary and return normally, as though it still held the lease.
  await heartbeat.assertHeld();
  const boundaryEvidence = buildBoundaryEvidence(executionRecovery ?? null);
  const boundaryAnalysis = evaluateRunBoundary({
    now: new Date().toISOString(),
    previous: null,
    runState: state,
    observedStrongProgress: false,
    observedWeakProgress: boundaryEvidence.conflictingEvidence.length > 0,
    continuitySuspicion: boundaryEvidence.continuitySuspicion,
  });

  if (boundaryAnalysis.status === "healthy") {
    return;
  }

  const evaluateOwnershipFor = (persistedOwnerRecord: OwnerRecord) => {
    const persistedOwnerStillSupported = derivePersistedOwnerStillSupported(persistedOwnerRecord);
    const supportingContinuityEvidence =
      persistedOwnerStillSupported && boundaryEvidence.continuityObservationComplete
        ? []
        : boundaryEvidence.supportingContinuityEvidence;

    return evaluateOwnership({
      ownerRecord: persistedOwnerRecord,
      persistedOwnerStillSupported,
      boundaryAnalysis,
      currentProcessStillTrusted: boundaryEvidence.currentProcessStillTrusted,
      supportingContinuityEvidence,
      knownSupersedingEpoch: null,
      lastTrustedBoundary: boundaryEvidence.lastTrustedBoundary,
      // §9.1: no production supplier in L1 — deliberately. L3 is where the first real
      // measured value appears.
      leaseFresh: "unknown",
    });
  };

  // Task 4 / owner-transfer-contention design §4: the whole read → evaluate → CAS transfer →
  // adopt span runs inside the heartbeat's own serialization queue, so no affirm (whether the
  // interval timer's or a directly-invoked one) can land between the read and the CAS — the
  // race defect 2 exploited — or between the CAS and `adopt()` — the residual L1's review
  // parked. `writeBoundaryArtifacts` below stays OUTSIDE: there is no reason to make the
  // heartbeat wait behind artifact writes.
  const { ownerRecord, ownership, nextOwnerEpoch, eligibleForContinuation } = await heartbeat.runExclusive(
    async () => {
      let ownerRecord = await readOwnerRecord(runDir);
      let ownership = evaluateOwnershipFor(ownerRecord);
      let nextOwnerEpoch: number | null = null;
      let eligibleForContinuation = false;

      if (boundaryAnalysis.status === "stale_candidate" && ownership.verdict === "OWNER_LOST" && ownership.takeoverAllowed) {
        try {
          // §4.3: the eight fields the draft CAN supply, assembled before the CAS so
          // persistOwnerTransfer can publish reconciliation-record.json inside the same
          // transaction as the transfer itself — see its own `+ newOwnerEpoch` fill-in.
          // `eligibleForContinuation: true` is not a placeholder: persistOwnerTransfer only
          // ever returns normally (never partially) and always with `eligibleForContinuation:
          // true` baked into its own return type, so a draft reaching persistOwnerTransfer is
          // published if and only if this value would already have been true.
          const reconciliationDraft: ReconciliationDraft = {
            staleSuspicionBasis:
              boundaryEvidence.continuitySuspicion.length > 0
                ? boundaryEvidence.continuitySuspicion
                : [boundaryAnalysis.staleCandidateReason ?? "unknown stale suspicion"],
            staleConfirmed: true,
            ownershipVerdict: ownership.verdict,
            lastTrustedBoundary: ownership.lastTrustedBoundary,
            conflictingEvidence: boundaryEvidence.conflictingEvidence,
            takeoverPermission: {
              allowed: ownership.takeoverAllowed,
              reason: buildTakeoverReason(ownership.takeoverAllowed),
            },
            priorOwnerEpoch: ownerRecord.currentOwnerEpoch,
            eligibleForContinuation: true,
          };
          const transfer = await persistOwnerTransfer(
            runDir,
            ownerRecord,
            buildProcessInstanceId(),
            new Date().toISOString(),
            "owner lost after reconciliation",
            reconciliationDraft,
          );
          // §6.1: this process just rotated the epoch TO ITSELF, so the record the heartbeat is
          // comparing against is stale exactly as it is after an affirm — and a stale expectation
          // here reads as a takeover by this same process (identical expected and observed
          // instance IDs) and refuses every side effect that follows, including the post-terminal
          // worktree cleanup. Adopting removes only that spurious refusal: this process
          // demonstrably still holds the record, because the CAS above only succeeded against the
          // record it expected. A genuine foreign transfer fails that CAS instead, and never
          // reaches this line.
          heartbeat.adopt(transfer.ownerRecord);
          nextOwnerEpoch = transfer.ownerRecord.currentOwnerEpoch;
          eligibleForContinuation = transfer.eligibleForContinuation;
        } catch (error) {
          if (error instanceof OwnerTransferLockBusyError) {
            // persistOwnerTransfer already retried the lock a bounded number of times (Task 2)
            // before giving up and reaching here. A busy lock this persistent abandons the transfer
            // exactly like a CAS mismatch does below, plus the evidence: the event stream — not the
            // reconciliation record (§5.3) — records why newOwnerEpoch stays null.
            await appendEvent(runDir, {
              type: "owner_transfer_contended",
              at: new Date().toISOString(),
              detail: "owner transfer abandoned: owner-transfer lock busy",
            });
          } else if (error instanceof OwnerTransferLockUnattributableError) {
            // Human ruling 106 (I-3(b)). Same containment as the busy branch above, for the same
            // reason: a refusal to overwrite must not be upgraded into a failed attempt. Measured
            // before this branch existed, from the criterion in leaseLifecycle.integration.test.ts:
            // the run ended `failed` instead of `exhausted`, because the sibling class is not an
            // OwnerTransferLockBusyError and fell through to the rethrow below.
            //
            // What differs from the busy branch is the detail: this lock will not clear on its own,
            // so the event carries the reason and the command that can clear it. Deliberately NOT a
            // new event type -- the shape of what happened (a transfer abandoned to a lock) is the
            // one this stream already names, and a second type would split every consumer of it.
            await appendEvent(runDir, {
              type: "owner_transfer_contended",
              at: new Date().toISOString(),
              detail: `owner transfer abandoned: ${String(error)}`,
            });
          } else if (error instanceof OwnerTransferLockLivenessUndeterminedError) {
            // *** ERRATUM (ls lock visibility, HUMAN RULING 133) -- the paragraph above is kept
            // verbatim and still applies to this sibling class, word for word: a refusal to
            // overwrite must not be upgraded into a failed attempt, and this is contained exactly
            // like the busy and unattributable branches for that same reason. What differs is only
            // the detail: this lock's liveness could not be determined at all (not "busy", not
            // "unattributable"), so the event carries String(error), which already names the
            // reason and the ccloop unlock escape hatch. Deliberately NOT a new event type, for
            // the same reason the busy and unattributable branches give: this stream already names
            // "a transfer abandoned to a lock", and a second type would split every consumer of it.
            await appendEvent(runDir, {
              type: "owner_transfer_contended",
              at: new Date().toISOString(),
              detail: `owner transfer abandoned: ${String(error)}`,
            });
          } else if (!(error instanceof OwnerTransferPreconditionError)) {
            throw error;
          }

          // Final review / §5.4, per human ruling: the entry guard's own justification applies
          // to THIS read more strongly than to the first one. `readOwnerRecord` runs
          // recoverInterruptedOwnerTransfer, which WRITES — and reaching this line means the
          // transfer just failed its CAS or found the lock busy for the whole retry window,
          // i.e. the strongest available evidence that a rival now owns the run, up to
          // OWNER_TRANSFER_LOCK_RETRY_ATTEMPTS * OWNER_TRANSFER_LOCK_RETRY_DELAY_MS of backoff
          // after the entry guard passed. A superseded process must not perform crash recovery
          // on a run it no longer owns; that is the same rule, at a later instant.
          //
          // This does NOT guard the transfer CAS itself — that keeps relying on its CAS alone,
          // which is what §5.4's "no third guard" was about.
          await heartbeat.assertHeld();
          try {
            ownerRecord = await readOwnerRecord(runDir);
          } catch (reReadError) {
            // M3: the branches above have just recorded this lock; the same lock blocking the re-read is not a second one.
            // Not after a busy lock: that event's fixed detail carries neither String(error) nor the `ccloop unlock` way
            // out, so the outer "recovery blocked" event is the only one that names it (M3 fix round 1).
            const contended = error instanceof OwnerTransferLockUnattributableError || error instanceof OwnerTransferLockLivenessUndeterminedError;
            if (contended && (reReadError instanceof OwnerTransferLockUnattributableError || reReadError instanceof OwnerTransferLockLivenessUndeterminedError)) {
              recordedContentions.add(reReadError);
            }
            throw reReadError;
          }
          ownership = evaluateOwnershipFor(ownerRecord);
        }
      }

      return { ownerRecord, ownership, nextOwnerEpoch, eligibleForContinuation };
    },
  );

  // Task 5 / §5.4 / §12 requirement 7: closes the drift window between the entry guard above
  // and this write — a window that contains a potentially complete epoch transfer. Inlined
  // rather than routed through runLoopFromState's `guardedWriteArtifacts` closure: that
  // wrapper is defined inside runLoopFromState and is not reachable from this module-level
  // function, which receives only `heartbeat` as a parameter. Matches how L1's other
  // `assertHeld` call sites are written.
  //
  // Unconditional, per human ruling: this layer's thesis is "only ever refuse, never grant."
  // A process that no longer holds the run must not write into it, including the case where
  // its own transfer attempt failed and it would otherwise fall back to writing a view of
  // someone else's already-completed reconciliation — that synthesis, if still wanted, is a
  // later layer's problem, not this one's. Accepted cost: a process whose own transfer failed
  // because another controller had already completed an equivalent one used to still write a
  // preserved/synthesized view of the winner (runLoop.integration.test.ts's two "preserves ...
  // winner reconciliation view" tests, re-expressed for this task to assert the refusal
  // instead).
  await heartbeat.assertHeld();

  // nextOwnerEpoch is non-null if and only if the transfer branch above ran persistOwnerTransfer
  // to completion (the try block's success path, never the catch): that call already published
  // reconciliation-record.json transactionally, with `newOwnerEpoch` filled in from
  // applyOwnerEpochTransfer's own output — a second write of the same record here would be
  // exactly the "winner writes it twice" this task removes. The loser / no-transfer-attempted
  // cases (nextOwnerEpoch still null) are unchanged: this call site remains their only writer.
  if (nextOwnerEpoch !== null) {
    // Forwarded even though this branch passes no reconciliationRecord and therefore cannot
    // reach the abandon branch today: the alternative is a call site that silently stops
    // routing the moment someone gives this branch a record.
    await writeBoundaryArtifacts(runDir, { boundaryAnalysis }, { onReconciliationWriteAbandoned });
  } else {
    await writeBoundaryArtifacts(runDir, {
      boundaryAnalysis,
      reconciliationRecord:
        boundaryAnalysis.status === "stale_candidate"
          ? {
              staleSuspicionBasis:
                boundaryEvidence.continuitySuspicion.length > 0
                  ? boundaryEvidence.continuitySuspicion
                  : [boundaryAnalysis.staleCandidateReason ?? "unknown stale suspicion"],
              staleConfirmed: true,
              ownershipVerdict: ownership.verdict,
              lastTrustedBoundary: ownership.lastTrustedBoundary,
              conflictingEvidence: boundaryEvidence.conflictingEvidence,
              takeoverPermission: {
                allowed: ownership.takeoverAllowed,
                reason: buildTakeoverReason(ownership.takeoverAllowed),
              },
              priorOwnerEpoch: ownerRecord.currentOwnerEpoch,
              newOwnerEpoch: nextOwnerEpoch,
              eligibleForContinuation,
            }
          : undefined,
    }, { onReconciliationWriteAbandoned });
  }
}

// Package 2 / debt 2: this used to be where the ownership guard lived, justified by the claim that
// it was "the only writer of a terminal loop-state.json". That claim was false (review finding
// F-1) and the guard has moved to createOwnedRunStateWriter, which task S4 in turn moved out of
// this module into ./ownedRunStateWriter.ts — see the erratum there. What
// stays true, and is all this function now claims, is that it is the only writer of a
// `loop_<terminal>` EVENT.
//
// The write goes through the injected writer, which may refuse it. The refusal is deliberately NOT
// propagated to the caller: the returned RunState and the `loop_<terminal>` event are unaffected
// by ownership, because nothing resumes off either (evaluateResumeEligibility does not read the
// event stream and the registry observes three files) while BOTH are load-bearing for reporting
// why THIS process stopped. assertHeld appends no event of its own by design, so this transition
// is the only thing that carries the stop reason out to the caller and into the log; suppressing
// it leaves a run that stopped for a lease reason naming nobody. So this process still reports its
// own stop, and the other owner's run status is left exactly as resumable as it was.
async function persistTerminalState(
  runDir: string,
  writeOwnedRunState: OwnedRunStateWriter,
  state: RunState,
  decision: TerminalDecision,
  reason: string,
  cause?: RunFailureCauseV1,
): Promise<RunState> {
  const terminalState = withFailureCause(transitionRunState(state, decision, reason), cause);
  await appendTransitionEvent(runDir, terminalState, `loop_${decision}`, reason);
  await writeOwnedRunState(runDir, terminalState);
  return terminalState;
}

/**
 * Failure causes (ccloop spec 2026-10-21-failure-causes-and-transient-retries-design.md §5): every failed or exhausted run
 * records a cause. A caller that knows it (rows 1-3) passes it; otherwise exhausted is a phase timeout or budget check
 * (row 4, budget-exhausted) and failed is unknown. A blocked_waiting_human gets one only when a rejection caused it.
 */
function withFailureCause(state: RunState, cause: RunFailureCauseV1 | undefined): RunState {
  if (cause !== undefined) return { ...state, failureCause: cause };
  if (state.status === "exhausted") return { ...state, failureCause: { cause: "budget-exhausted", phase: null, retries: 0, detail: null } };
  if (state.status === "failed") return { ...state, failureCause: { cause: "unknown", phase: null, retries: 0, detail: null } };
  return state;
}

/**
 * Orca issue #262: an execute stopped by its phase timeout with no result, whose call had already ended for a reason of its
 * own (the idle watchdog's `stalled`, a `network` error, ...), records that cause instead of row 4's `budget-exhausted`; the
 * status and stop reason stay the timeout's. A call cause of `budget-exhausted` or `unknown` says nothing more than row 4.
 */
function timedOutCallCause(abortedError: unknown): RunFailureCauseV1 | undefined {
  const attached = abortedError instanceof PhaseExecutionError ? abortedError.attached : undefined;
  if (attached === undefined || attached.classification.cause === "budget-exhausted" || attached.classification.cause === "unknown") return undefined;
  return { cause: attached.classification.cause, phase: "execute", retries: attached.retries, detail: attached.classification.detail };
}

/** Spec §5 row 1: a verifier rejection's category. */
/**
 * Orca spec 2026-12-24-checks-decide §3 S4: a required check that is red after a failed setup command names that command, one
 * evidence entry each. Orca's ladder reads the prefix (ladderSkip.ts): another run would meet the same setup.
 */
export const SETUP_EVIDENCE_PREFIX = "setup command failed: ";
function withFailedSetup(verification: VerificationResult, setup: SetupReport | undefined): VerificationResult {
  if (setup === undefined || setup.failed.length === 0 || verification.approved || verification.rejectCategory !== "required-check-failed") return verification;
  return { ...verification, evidence: [...verification.evidence, ...setup.failed.map(({ command, how }) => `${SETUP_EVIDENCE_PREFIX}${causeDetail(command)} ${causeDetail(how)}`)] };
}

function rejectionCause(rejectCategory: string): RunFailureCauseV1 {
  return { cause: rejectCategory === "required-check-failed" ? "required-check-failed" : "verifier-rejected", phase: "verify", retries: 0, detail: null };
}

/** Spec §5 rows 2-3: the cause an adapter attached to an error or a runner-built partial, else unknown. */
function phaseCause(value: unknown, phase: PhaseName | null): RunFailureCauseV1 {
  const attached = attachedCause(value);
  const knownPhase = phase === "plan" || phase === "execute" || phase === "verify" ? phase : null;
  return attached === undefined ? { cause: "unknown", phase: knownPhase, retries: 0, detail: null }
    : { cause: attached.classification.cause, phase: knownPhase, retries: attached.retries, detail: attached.classification.detail };
}

export async function runLoop(
  contract: LoopContract,
  runDir: string,
  adapter: RuntimeAdapter | (() => RuntimeAdapter),
  hooks?: RunControlHooks,
): Promise<RunState> {
  const recoveryInput=hooks?.savedResultRecovery ?? (hooks?.taskResultInput?.mode === "verify-saved-result" ? hooks.taskResultInput as import("../control/protocol.js").LoopStartEnvelope : undefined);
  const recoveryFunding=recoveryInput ? (await loadSavedResultRecovery(recoveryInput)).admission.funding : undefined;
  if(recoveryFunding){
    const grant=recoveryFunding.freshGrant.work;
    if(hooks?.workGrant && canonicalHash(hooks.workGrant)!==canonicalHash(grant))throw new Error("saved-result-funding-invalid");
    contract={...contract,executionPolicy:{...contract.executionPolicy,tokenBudget:grant.tokens,maxAttempts:grant.attempts,totalRuntimeBudgetMs:grant.activeMs}};
  } else if (hooks?.workGrant !== undefined) {
    const grant = budgetAmountSchema.parse(hooks.workGrant);
    contract = { ...contract, executionPolicy: { ...contract.executionPolicy,
      tokenBudget: minTokenCeiling(contract.executionPolicy.tokenBudget, grant.tokens),
      maxAttempts: Math.min(contract.executionPolicy.maxAttempts, grant.attempts),
      totalRuntimeBudgetMs: Math.min(contract.executionPolicy.totalRuntimeBudgetMs, grant.activeMs),
    } };
  }
  if(recoveryInput) { boundSavedResultRuntime(recoveryInput.work.contract,contract,recoveryFunding!.freshGrant.work); await loadSavedResultRecovery(recoveryInput); await persistSavedResultMode(runDir,recoveryInput); }
  else if(await readSavedResultMode(runDir)) throw new Error("saved-result-mode-conflict");
  const state = transitionRunState(initialState(contract), "planning");
  if(recoveryInput)state.savedResult={mode:"verify-saved-result",packageHash:recoveryInput.savedResultRecovery!.packageHash,admissionHash:recoveryInput.savedResultRecovery!.admissionHash,recoveryOf:recoveryInput.savedResultRecovery!.recoveryOf,funding:recoveryFunding!};
  if (hooks?.taskResultInput?.protocol === 4 && state.budgetSnapshot.tokenRemainingStatus === undefined) {
    state.budgetSnapshot.tokenRemainingStatus = "known";
  }
  state.recentFailures = hooks?.allowanceContinuation?.recentFailures ?? [];
  const ownerRecord = buildInitialOwnerRecord(contract, state);
  await initializeRunFiles(runDir, contract, state);
  // §7: as early as possible, but never before initializeRunFiles — the gate may append an
  // event and events.jsonl does not exist yet.
  //
  // §7.0: this comment used to claim ensureFreshRunDir had already thrown on any pre-existing
  // run file, so that "no owner record" was the ONLY observation reachable here. Both halves
  // are false, by reading. ensureFreshRunDir (fileStore.ts, blockingPaths) blocks a
  // pre-existing loop-contract.json, loop-state.json or events.jsonl, plus a non-empty
  // attempts/ or worktrees/ — owner-record.json is not on that list. And checkRunLease returns
  // rather than refuses for a record carrying no lease (leaseGate.ts §5.0) and for an expired
  // one (§7). It still REFUSES on three paths, so do not read the above as "anything passes
  // through": a non-ENOENT read failure rethrows, a structurally invalid record throws out of
  // parseOwnerRecordForLease (ownership/lease.ts), and a fresh lease naming another process
  // throws RunLeaseHeldError. leaseGate.ts and lease.ts both say so at their own call sites.
  //
  // So "no owner record" is the ordinary observation here and not the only reachable one, and
  // the writeOwnerRecord below is not guaranteed to be a creation. Reaching that overwrite does
  // require out-of-band tampering rather than any path this codebase takes: initializeRunFiles
  // writes loop-contract.json and never owner-record.json, and owner-record.json is first
  // written below this gate, so a directory this code produced always trips ensureFreshRunDir
  // first. It is constructible by deleting the blocking files while keeping owner-record.json.
  //
  // The code is unchanged: the gate taking no position on those two states is leaseGate's
  // stated design, not an oversight. Only the claim about what can be observed was wrong.
  await checkRunLease(runDir, ownerRecord.currentProcessInstanceId, Date.now());
  await writeOwnerRecord(runDir, ownerRecord);
  await appendTransitionEvent(runDir, state, "loop_planning", "run initialized and ready to plan");

  // §6.0: started only now — after the gate admitted this process AND the record naming it
  // is on disk — so it can never affirm a lease this process does not hold.
  const leaseLoss = createLeaseLossSignal();
  const heartbeat = startLeaseHeartbeat({
    runDir,
    ownerRecord,
    onLeaseLost: (error) => {
      leaseLoss.lost = error as RunLeaseLostError;
    },
  });

  try {
    const result = await runLoopFromState(contract, runDir, adapter, state, heartbeat, leaseLoss, hooks);
    // Orca #349 review: a session deletion the last phase recorded as failed gets its one retry before the hand-off.
    await retryFailedSessionDeletions(runDir);
    await hooks?.onRunSettledBeforeLeaseRelease?.(result);
    return result;
  } finally {
    // §6.0: every exit path — normal completion, stop-boundary exit, and any throw.
    await heartbeat.stop();
  }
}

// Task 3: exported so tests can pin `runExclusive` directly. A no-op here would silently
// delete every owner transfer performed without a live heartbeat (this is the default
// heartbeat for runLoopFromState, below) — it must execute `fn` and return its result.
export const INERT_LEASE_HEARTBEAT: LeaseHeartbeat = {
  adopt: () => {},
  affirmNow: async () => {},
  assertHeld: async () => {},
  runExclusive: (fn) => fn(),
  stop: async () => {},
};

// §8: the caller-owned slot a lost-lease notification lands in. runLoopFromState checks it
// at phase boundaries rather than being called back into directly, so the check point is
// always a place the loop chose to look, never wherever the heartbeat happens to fire.
export type LeaseLossSignal = { lost: RunLeaseLostError | null };

export function createLeaseLossSignal(): LeaseLossSignal {
  return { lost: null };
}

// Task B2 / L3 §5.4: the caller-owned slot a stop request lands in, shaped exactly like
// LeaseLossSignal above and read at the same phase boundary, for the same reason — the loop
// checks a place it chose to look rather than being called back into wherever a signal handler
// happens to fire. This layer provides the SLOT only: the signal handler that sets it lives in
// cli.ts, not here and not in sweepRuns.ts.
export type StopRequestSignal = { requested: boolean };

export function createStopRequestSignal(): StopRequestSignal {
  return { requested: false };
}

export interface RunControlHooks {
  savedResultRecovery?: import("../control/protocol.js").LoopStartEnvelope;
  onRecoveryAttemptEntered?:(input:{attempt:number})=>Promise<void>;
  /** Task setup commands (spec 2026-11-04 §4.4; fix round 2 ruling): called once for every setup that ran -- passed,
   * failed, interrupted by a handoff, or ended by another error -- but not on a lease loss, so the attempt's setup time and
   * measured-zero usage are always observed. */
  onSetupEnded?: (input: { attempt: number; elapsedMs: number; outcome: "ok" | "failed" | "handoff" | "error" }) => Promise<void>;
  workGrant?: BudgetAmount;
  tokenPolicy?: TokenPolicy;
  /**
   * Live token ceiling (Orca tester follow-up G part 2): the run's current ceiling (re-read while a phase streams) and the
   * work tokens earlier invocations of this run already recorded, so the whole run's total is compared.
   */
  liveCeiling?: { current(): LiveCeiling; baseTokens: number };
  /** Live notes (Orca follow-up G Part 5): the worker's inbox, read once at every phase start; absent for a recovery. */
  liveNotes?: import("../runtime/types.js").LiveNoteInbox;
  /** Only the worker supplies this, after validating the checkpoint and reachable artifacts. */
  allowanceContinuation?: { nextPhase: "plan" | "execute" | "verify"; plan: AttemptPlan | null; execution: ExecutionResult | null; recentFailures?: FailureFingerprint[]; lastRejectionEvidence?: string[];
    /** #478: the continuation of a live-ceiling stop that cut `nextPhase` mid-call; that phase's prompt carries CEILING_RESUME_NOTE. */
    interrupted?: true };
  /** Trusted accepted control envelope supplied only by the worker. */
  taskResultInput?: StartEnvelopeV3;
  /** Only supported original provider evidence can create a recovery capsule. */
  executionFormatCapture?: {config:MaterializedAgentConfigV1};
  /** An exhausted completion's pre-cleanup capture; the same providers whose original evidence can be proven. */
  exhaustedCompletionCapture?: {config:MaterializedAgentConfigV1};
  ompWithoutFinalCapture?: {config:MaterializedAgentConfigV1};
  firstWorkspaceInput?: InputCheckpointV1;
  /** Multi-repo runs (review M8): each extra repository's base from the envelope, compared with its worktree's HEAD. */
  extraRepoBases?: Record<string, string>;
  stopRequested?: StopRequestSignal;
  phaseSignal?: AbortSignal;
  onPhaseSettled?: (observation: {
    phase: "plan" | "execute" | "verify";
    attempt: number;
    elapsedMs: number;
    tokenUsage: number | null;
    usageEvidence: UsageEvidence | undefined;
    /** Orca accounts plan B2 (2026-10-07): the phase result's per-model breakdown; the key is absent when it had none. */
    modelUsage?: ModelUsageV1[];
    // Agent selection (2026-09-26) §4.7b: true only when the phase returned its result; a phase settled
    // with no result, or only with usage observed before an abort, is false.
    completedWithResult: boolean;
  }) => Promise<void>;
  onProcessRegistered?: (process: {
    pid: number;
    pgid: number;
    startedAt: string;
    phase: string;
  }) => Promise<void>;
  onRunSettledBeforeLeaseRelease?: (state: RunState) => Promise<void>;
}

// A8 §4.3/§5.4: the seventh parameter is an OBJECT, not a scalar, so later layers (B2, C1) add
// KEYS here rather than further positional parameters. The parameter count stops growing at
// seven.
export type RunLoopFromStateOptions = RunControlHooks & {
  onReconciliationWriteAbandoned?: (detail: string) => void;
};

export async function runLoopFromState(
  contract: LoopContract,
  runDir: string,
  adapter: RuntimeAdapter | (() => RuntimeAdapter),
  initialLoopState: RunState,
  heartbeat: LeaseHeartbeat = INERT_LEASE_HEARTBEAT,
  leaseLoss: LeaseLossSignal = { lost: null },
  options?: RunLoopFromStateOptions,
): Promise<RunState> {
  if (initialLoopState.budgetSnapshot.tokenBudgetRemaining === null && contract.executionPolicy.tokenBudget !== null) {
    throw new Error("token-usage-unknown");
  }
  let state = initialLoopState;
  const durableMode=await readSavedResultMode(runDir);
  const explicitRecovery=options?.savedResultRecovery ?? (options?.taskResultInput?.mode === "verify-saved-result" ? options.taskResultInput as import("../control/protocol.js").LoopStartEnvelope : undefined);
  if(explicitRecovery && (!durableMode || JSON.stringify(explicitRecovery)!==JSON.stringify(durableMode))) {
    if(!durableMode || canonicalHash(explicitRecovery)!==canonicalHash(durableMode))throw new Error("saved-result-mode-conflict");
  }
  const recovery=durableMode ? await loadSavedResultRecovery(durableMode) : undefined;
  if(recovery){registerAttemptRefNamespace(runDir,recovery.input.claim.runId);boundSavedResultRuntime(recovery.input.work.contract,contract,recovery.admission.funding.freshGrant.work);if(canonicalHash(state.savedResult?.funding)!==canonicalHash(recovery.admission.funding))throw new Error("saved-result-funding-invalid");}
  const inheritedAttempts=recovery?.admission.funding.inheritedUsage.attempts ?? options?.tokenPolicy?.inheritedUsage.attempts ?? 0;
  if((state.savedResult!==undefined)!==(recovery!==undefined)||recovery&&(state.savedResult!.packageHash!==recovery.input.savedResultRecovery!.packageHash||state.savedResult!.admissionHash!==recovery.input.savedResultRecovery!.admissionHash))throw new Error("saved-result-mode-conflict");
  if(recovery && (state.savedResult?.entry || await hasSavedResultEntry(runDir))){
    const recovered=await recoverSavedResultEntry(runDir,state,recovery);
    await createOwnedRunStateWriter()(runDir,recovered);return recovered;
  }
  if(recovery && state.attemptsUsed > 0 && !await hasPreparedSavedResultProof(runDir,state))throw new Error("saved-result-lifecycle-unavailable");
  const providerOptions=recovery ? {...options,onProcessRegistered:async(registration:{pid:number;pgid:number;startedAt:string;phase:string})=>{
    await options?.onProcessRegistered?.(registration);
    await assertSavedResultFence(recovery.input,recovery.admission);
  }} : options;
  if(recovery)state={...state,status:"planning"};
  // Ruling B (spec §5.2): the evidence of the last rejection, for the next attempt's plan and execute. Set from the worker's
  // allowance continuation or, after a crash, read back from disk; then on every retry.
  let lastRejectionEvidence: string[] | null = state.recentFailures.length === 0 ? null
    : options?.allowanceContinuation?.lastRejectionEvidence ?? await readRejectionEvidence(runDir, state);
  // Prior-failures spec 2026-10-21 §2.2: earlier runs' failures from the accepted envelope (the worker re-parses it on
  // every start, so a crash resume sees the same bytes), for plan and execute only while this run has no failure of its
  // own; from the first fingerprint on, B's last failure is the only one, byte-identical to before. runId stays behind.
  const priorFailures: PriorFailure[] | undefined = options?.taskResultInput?.work.kind === "loop"
    ? options.taskResultInput.work.priorFailures?.map(({ runId: _runId, ...failure }) => failure)
    : undefined;
  // Operator note (Orca spec 2026-10-23-live-transcript-design.md §10.2.6): from the accepted envelope, for plan and execute
  // of the attempts its scope names; never for verify.
  // Task handoffs (Orca spec 2026-11-12 tester follow-up G §10.2): from the accepted envelope, for plan and execute of every
  // attempt; a saved-result recovery takes none (the envelope refuses it beside mode).
  const handoffDirs = options?.taskResultInput?.work.kind === "loop" && options.taskResultInput.mode === undefined ? options.taskResultInput.work.handoff : undefined;
  const handoffFor = (): { handoff?: import("../runtime/types.js").HandoffDirs } => handoffDirs === undefined ? {} : { handoff: handoffDirs };
  // Live notes (Orca spec 2026-11-12 tester follow-up G Part 5): taken once per phase start (never per transient retry), and
  // put into that phase's context only when there are any.
  const liveNotesAt = async (phase: PhaseName, attempt: number): Promise<{ liveNotes?: import("../runtime/types.js").LiveNote[] }> => {
    if (options?.liveNotes === undefined) return {};
    const notes = await options.liveNotes.take(phase, attempt);
    return notes.length === 0 ? {} : { liveNotes: notes };
  };
  const noteFor = operatorNoteGate(options?.taskResultInput?.work.kind === "loop" ? options.taskResultInput.work.operatorNote : undefined);
  // Memory in runs (Orca spec 2026-11-20-memory-in-runs-and-read-api-design.md §3): from the accepted envelope, for plan and
  // execute of every attempt (the run's frozen bundle, not a per-attempt note); verify builds its context without this
  // spread, and a saved-result recovery takes none (the envelope refuses the key beside mode).
  const memory = options?.taskResultInput?.work.kind === "loop" && options.taskResultInput.mode === undefined ? options.taskResultInput.work.memory : undefined;
  const memoryFor = (): { memory?: import("../runtime/types.js").RunMemory } => memory === undefined ? {} : { memory };
  const lastFailureContext = (): { lastFailure?: LastFailure; priorFailures?: PriorFailure[] } => {
    const last = state.recentFailures.at(-1);
    if (last === undefined) return priorFailures === undefined ? {} : { priorFailures };
    return { lastFailure: { rejectCategory: last.rejectCategory, failingCommand: last.failingCommand, evidence: lastRejectionEvidence } };
  };
  // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.7, review M4): execution-format capture saves one repository,
  // so it is not entered for a run with extra repositories.
  const formatCapture = contract.context.additionalRepos === undefined ? options?.executionFormatCapture : undefined;
  const ompCapture=contract.context.additionalRepos===undefined&&contract.context.setupCommands===undefined&&contract.verification.commandChecksDecideGoal===true&&options?.ompWithoutFinalCapture?.config.kind==='omp'?options.ompWithoutFinalCapture:undefined;
  let activeAdapter: RuntimeAdapter | null = typeof adapter === "function" ? null : adapter;
  let activePhase: PhaseName | null = null;
  let observedTokens = 0;
  let observationsKnown = true;
  const settledPhases = new Set<string>();
  const settlePhase = async (
    phase: PhaseName,
    attempt: number,
    elapsedMs: number,
    result?: { tokenUsage?: number; usageEvidence?: UsageEvidence; modelUsage?: ModelUsageV1[] } | null,
    usageOnly = false,
    retainPhaseContext = false,
  ): Promise<void> => {
    const key = `${attempt}:${phase}`;
    if (settledPhases.has(key)) return;
    if (result?.tokenUsage === undefined) observationsKnown = false;
    else {
      observedTokens += result.tokenUsage;
      if (!Number.isSafeInteger(observedTokens) || observedTokens < 0) throw new Error("control-usage-invalid");
    }
    state = applyPhaseUsage(state, elapsedMs, result?.tokenUsage);
    settledPhases.add(key);
    if (!retainPhaseContext && activePhase === phase) activePhase = null;
    await options?.onPhaseSettled?.({
      phase,
      attempt,
      elapsedMs,
      tokenUsage: result?.tokenUsage ?? null,
      usageEvidence: result?.usageEvidence,
      ...(result?.modelUsage === undefined ? {} : { modelUsage: result.modelUsage }),
      completedWithResult: !usageOnly && result !== undefined && result !== null,
    });
  };
  const persistHandoffBoundary = async (type: "handoff_boundary" | "handoff_interrupted", detail: string): Promise<RunState> => {
    await appendEvent(runDir, { type, at: new Date().toISOString(), detail });
    await writeOwnedRunState(runDir, state);
    return state;
  };
  const parkAllowance = async (nextPhase: "plan" | "execute" | "verify", failure?: FailureFingerprint): Promise<RunState | null> => {
    if(recovery)return null;
    const policy = options?.tokenPolicy;
    if (!policy || !observationsKnown || state.budgetSnapshot.tokenBudgetRemaining !== 0
      || state.budgetSnapshot.timeRemainingMs === 0 || state.budgetSnapshot.attemptsRemaining === 0
      || !policy.bindingCauses.some(cause => cause === "group" || cause === "spend-cap")) return null;
    const total = policy.inheritedUsage.tokens + observedTokens;
    if (!Number.isSafeInteger(total) || remainingTokens(policy.authoredTokenCeiling, total) === 0) return null;
    const waiting = { ...transitionRunState(state, "blocked_waiting_human", "token allowance depleted"),
      waitingOnHuman: false, waitingCause: "token-allowance" as const, allowanceNextPhase: nextPhase,
      recentFailures: failure ? [...state.recentFailures, failure] : state.recentFailures };
    await appendTransitionEvent(runDir, waiting, "loop_blocked_waiting_human", "token allowance depleted");
    await writeOwnedRunState(runDir, waiting);
    return waiting;
  };
  // Live token threshold (issue #225): computed from the remainder each phase starts with. A run that can park on its
  // allowance (group or spend-cap, as parkAllowance reads it) keeps parking with the paid phase's evidence; it is not
  // stopped mid-phase, which would end it exhausted instead.
  const phaseTokenThreshold = (): number | null => !recovery && options?.tokenPolicy?.bindingCauses.some((cause) => cause === "group" || cause === "spend-cap") === true
    ? null : liveTokenThreshold(state.budgetSnapshot.tokenBudgetRemaining);
  // Live token ceiling (Orca tester follow-up G part 2): the run's whole work tokens (earlier invocations' plus this one's
  // settled phases) against the ceiling Orca keeps current. Mid-call it is re-evaluated on every observation; before each
  // phase it is checked at the boundary, which is the only stop for an adapter that reports usage only as a turn ends (codex).
  const liveCeiling = recovery ? undefined : options?.liveCeiling;
  const ceilingRunTokens = (): number => (liveCeiling?.baseTokens ?? 0) + observedTokens;
  const phaseCeiling = () => liveCeiling === undefined ? undefined : { current: () => liveCeiling.current(), runTokensBeforePhase: ceilingRunTokens() };
  const liveCeilingStopOf = (ceiling: LiveCeiling, phase: PhaseName, at: LiveCeilingStopV1["at"]): LiveCeilingStopV1 =>
    ({ revision: ceiling.revision, tokens: ceiling.tokens, cause: ceiling.cause, observedTokens: ceilingRunTokens(), phase, at });
  const boundaryCeilingStop = (phase: PhaseName): LiveCeilingStopV1 | undefined => {
    const ceiling = liveCeiling?.current();
    return ceiling !== undefined && ceilingReachedAtBoundary(ceilingRunTokens(), ceiling) ? liveCeilingStopOf(ceiling, phase, "boundary") : undefined;
  };
  const handoffRequested = (): boolean => options?.stopRequested?.requested === true;
  const handoffAborted = (): boolean => options?.phaseSignal?.aborted === true;
  // A live-ceiling stop keeps its paid work (Orca #478, Orca spec 2026-11-25-ceiling-stop-keeps-work-design.md §5.1): a stop
  // Orca can lift (group, pause-line) of a run that paid for at least one attempt stays the same terminal `exhausted` stop and
  // also names the phase its continuation resumes at (`allowanceNextPhase`, read by the handoff packet builder). A phase cut
  // mid-call that is resumed is named by a `ceiling_interrupted` event, so its never-written file is not listed as missing.
  // Not resumable => the stop of before, byte for byte.
  const resumableCeilingStop = (stop: LiveCeilingStopV1): boolean => !recovery && options?.tokenPolicy !== undefined
    && contract.context.additionalRepos === undefined && stop.cause !== "task-cap" && observationsKnown && state.attemptsUsed >= 1
    && state.budgetSnapshot.timeRemainingMs > 0 && !handoffRequested() && !handoffAborted();
  const ceilingStopState = async (stop: LiveCeilingStopV1, nextPhase: "plan" | "execute" | "verify"): Promise<RunState> => {
    if (!resumableCeilingStop(stop)) return { ...state, liveCeilingStop: stop };
    if (stop.at === "mid-call" && stop.phase === nextPhase) {
      await appendEvent(runDir, { type: "ceiling_interrupted", at: new Date().toISOString(), detail: `${nextPhase} in attempt ${state.currentAttempt}` });
    }
    return { ...state, liveCeilingStop: stop, allowanceNextPhase: nextPhase };
  };
  // The continuation of a phase cut mid-call (§5.1 "Interrupted-phase note"): that phase's prompt carries one note, through
  // the live-note channel, at the resumed attempt only. It is not an Orca note, so the inbox records no delivery of it.
  const notesAt = async (phase: PhaseName, attempt: number): Promise<{ liveNotes?: import("../runtime/types.js").LiveNote[] }> => {
    const taken = await liveNotesAt(phase, attempt);
    const resumed = options?.allowanceContinuation;
    if (recovery || attempt !== 1 || resumed?.interrupted !== true || resumed.nextPhase !== phase) return taken;
    return { liveNotes: [...(taken.liveNotes ?? []), { id: "ccloop-ceiling-resume", text: CEILING_RESUME_NOTE, at: new Date().toISOString() }] };
  };

  // Package 2 / debt 2, review round 1: created per invocation, so the abandonment-event latch is
  // scoped to this run of the loop rather than to the process. Every loop-state.json write below
  // goes through it — see createOwnedRunStateWriter for why the guard lives in the writer rather
  // than at the decision sites.
  const writeOwnedRunState = createOwnedRunStateWriter();

  // §8.1: writing attempt artifacts is a side effect, so every such write inside the attempt
  // body goes through here. Deliberately NOT pushed down into writeCompletedAttemptArtifacts:
  // that function is also called from the failure path, which has already abandoned.
  const guardedWriteArtifacts = async (
    write: () => Promise<void>,
  ): Promise<void> => {
    await heartbeat.assertHeld();
    await write();
  };

  const captureResult = async (
    attempt: number,
    worktreePath: string,
    execution: ExecutionResult | null,
    verification?: VerificationResult,
    verificationStarted = false,
    verificationNotRun = false,
  ): Promise<void> => {
    if (options?.taskResultInput === undefined || execution === null) return;
    await heartbeat.runExclusive(async () => {
      await captureTaskResult({
        input: options.taskResultInput!, runDir, worktreePath, attempt, execution,
        verification, verificationStarted, verificationNotRun, assertHeld: () => heartbeat.assertHeld(),
      });
    });
  };

  while (true) {
    await writeOwnedRunState(runDir, state);
    // §6: the event-driven refresh. It survives environments where the timer is unreliable
    // and additionally evidences that the loop is making progress rather than merely alive.
    await heartbeat.affirmNow();

    // §8: stop at a phase boundary rather than mid-attempt, so the run never tears down
    // state a new owner might be reading. Launch no further attempt.
    if (leaseLoss.lost !== null) {
      return await persistTerminalState(runDir, writeOwnedRunState, state, "cancelled", "lease_lost");
    }

    // Task B2 / L3 §5.4: the same phase boundary, one checkpoint later. Ordered AFTER the lease
    // check on purpose — a lost lease keeps routing exactly where it always did, so this adds a
    // refusal and changes none.
    //
    // Fitted to this checkpoint ONLY, not to the second `leaseLoss.lost !== null` further down.
    // Two reasons, and the first is why the two would contradict each other: this one sits above
    // `const attempt = state.attemptsUsed + 1` just below, so stopping here spends no attempt,
    // while the other sits inside an attempt that has already been counted — and the writeRunState
    // a few lines above has just persisted `state`, so loop-state.json and the returned value are
    // byte-identical, which is what makes a stop cost the run nothing. The second reason is that
    // the finer granularity buys nothing anyway: reaching the other checkpoint means execute has
    // already run and already been paid for.
    //
    // Deliberately NOT persistTerminalState: a stop means "this process is done acting", not
    // "this run is over", and nothing in this codebase leads back out of a terminal status. The
    // event is the only record that a human asked for this, and nothing reads it — registry
    // observes three files and evaluateResumeEligibility does not read the event stream — so the
    // next sweep cannot tell this apart from an OOM kill. That is accepted here, not overlooked:
    // both want the same handling, and distinguishing them needs a new observed disk field.
    if (options?.stopRequested?.requested === true) {
      await appendEvent(runDir, {
        type: "stop_requested",
        at: new Date().toISOString(),
        detail: `stop requested at a phase boundary before attempt ${state.attemptsUsed + 1}`,
      });
      return state;
    }

    if (hasBudgetExceeded(state) || (state.budgetSnapshot.attemptsRemaining === 0 && (!recovery || state.attemptsUsed === 0)) || options?.workGrant?.sessions === 0) {
      // Spec §5 row 1 (round 2 I-B): right after a persisted rejection (status planning, a recentFailures entry, no new
      // attempt started) the budget/attempt stop keeps the rejection's category. Read from the persisted state, so it
      // holds across a crash resume.
      const lastRejection = state.status === "planning" ? state.recentFailures.at(-1) : undefined;
      return await persistTerminalState(runDir, writeOwnedRunState, state, "exhausted", BUDGET_EXHAUSTED_REASON,
        lastRejection === undefined ? undefined : rejectionCause(lastRejection.rejectCategory));
    }
    const ceilingBeforeAttempt = boundaryCeilingStop(state.attemptsUsed === 0 ? options?.allowanceContinuation?.nextPhase ?? "plan" : "plan");
    if (ceilingBeforeAttempt !== undefined) {
      return await persistTerminalState(runDir, writeOwnedRunState, await ceilingStopState(ceilingBeforeAttempt, "plan"), "exhausted", LIVE_CEILING_STOP_REASON);
    }
    const attempt = recovery ? 1 : state.attemptsUsed + 1;

    let worktreePath: string | null = null;
    let infraRetryUsed = false;
    let initializedBase: string | null = null;

    while (!worktreePath) {
      try {
        // §8.1: adding a worktree mutates the repository, so the lease is re-checked here —
        // inside the retry loop, because the retry can be a long way from the first attempt.
        await heartbeat.assertHeld();
        // Preserve the ordinary fresh-workspace HEAD choice, but freeze the exact commit
        // before creating it. Each retry/attempt gets its own actual initialization fact.
        if (!(attempt === 1 && options?.firstWorkspaceInput) && (formatCapture||ompCapture||options?.exhaustedCompletionCapture)) {
          initializedBase = (await execFileAsync("/usr/bin/git", ["rev-parse", "HEAD^{commit}"], {cwd:contract.context.repoPath})).stdout.trim();
        }
        worktreePath = (recovery
          ? await materializeSavedResult(contract.context.repoPath,runDir,attempt,recovery)
          : attempt === 1 && options?.firstWorkspaceInput
          ? await materializeFirstWorkspace(contract.context.repoPath, runDir, attempt, options.firstWorkspaceInput)
          : await createAttemptWorkspace(contract.context.repoPath, runDir, attempt, initializedBase ?? undefined)).worktreePath;
        if (contract.context.additionalRepos !== undefined) {
          // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.2): the extra worktrees, after the primary. A failure
          // takes the primary off again (no agent has run in it, so there is nothing to publish) and goes through the same
          // infrastructure retry as a failed primary.
          try {
            await createExtraAttemptWorktrees(contract, runDir, attempt, worktreePath, options?.extraRepoBases);
          } catch (error) {
            const made = worktreePath;
            worktreePath = null;
            await cleanupAttemptWorkspace(contract.context.repoPath, made).catch(() => undefined);
            throw error;
          }
        }
      } catch (error) {
        // §8.1: a refused lease is not a workspace-infrastructure failure and must consume
        // neither the infra retry nor the blocked_waiting_human escalation below. No worktree
        // was created, so there is nothing to abandon in place; the attempt simply never
        // starts and the run stops here.
        if (isLeaseStopError(error)) {
          return await persistTerminalState(runDir, writeOwnedRunState, state, "cancelled", error.stopReason);
        }

        if (infraRetryUsed) {
          await appendEvent(runDir, {
            type: "workspace_create_failed",
            at: new Date().toISOString(),
            detail: String(error),
          });
          state = await persistTerminalState(
            runDir,
            writeOwnedRunState,
            state,
            "blocked_waiting_human",
            `workspace unavailable: ${String(error)}`,
          );
          return state;
        }

        infraRetryUsed = true;
        await appendEvent(runDir, { type: "workspace_retry", at: new Date().toISOString(), detail: String(error) });
      }
    }

    // Intermittent checks (Orca spec 2026-12-02 §8.C): the run base the change is read against, the commit the run's first
    // attempt started from (initializedBase when it was frozen, else the new worktree's HEAD), kept for later attempts.
    if (contract.verification.intermittentChecks === "rerun-v1" && !recovery) {
      await recordCheckBase(runDir, initializedBase ?? (await execFileAsync("/usr/bin/git", ["rev-parse", "HEAD^{commit}"], { cwd: worktreePath })).stdout.trim());
    }

    // A continuation workspace is fully hash- and state-verified before an
    // adapter can observe it or create an external agent process.
    const attemptAdapter = activeAdapter ??= (adapter as () => RuntimeAdapter)();

    let plan: AttemptPlan | null = null;
    let execution: ExecutionResult | null = null;
    let verification: VerificationResult | null = null;
    let attemptStartHead: string | null = null;
    let resolvedSourceBase = options?.firstWorkspaceInput ? null : initializedBase;
    let verifierEntered = false;

    try {
      const startHead = await markStart(worktreePath);
      attemptStartHead = startHead;
      if ((formatCapture||ompCapture||options?.exhaustedCompletionCapture) && options?.taskResultInput?.work.kind === "loop" && options.firstWorkspaceInput) {
        resolvedSourceBase = await resolveCheckpointOriginalBase(options.taskResultInput.work.base, worktreePath, startHead);
      }
      state = consumeAttemptBudget(state, contract, attempt);
      await writeOwnedRunState(runDir, state);
      if(recovery){await options?.onRecoveryAttemptEntered?.({attempt});state=await prepareSavedResultVerification(runDir,worktreePath,recovery,state);await writeOwnedRunState(runDir,state);}

      if(recovery?.verificationOnly){
        const observedPaths=recovery.actualChangedPaths;
        const pathPolicy=await judgeAttemptPaths(contract,worktreePath,observedPaths);
        if(pathPolicy.humanGateHit){
          state=await persistTerminalState(runDir,writeOwnedRunState,withPathEvidence(state,pathPolicy),'blocked_waiting_human',pathPolicy.reason??'human gate or denylist hit');
          return state;
        }
        state=transitionRunState(state,'executing');
        await appendTransitionEvent(runDir,state,'attempt_started',`verification-only attempt ${attempt}`);
        state=transitionRunState(state,'verifying');
        await writeOwnedRunState(runDir,state);
        await heartbeat.assertHeld();
        await testCrashPoint('saved-result-before-entry');
        state=await enterSavedResultVerification(runDir,worktreePath,recovery,state);
        await writeOwnedRunState(runDir,state);
        verifierEntered=true;activePhase='verify';
        const verifyTimeoutMs=getPhaseTimeoutMs(contract,state);
        const checked=await runPhaseWithTimeout(verifyTimeoutMs,async(signal)=>{
          const result=await runRequiredChecks(contract.verification.requiredChecks,worktreePath!,observedPaths,signal,
            (command,index)=>runSavedResultCheck(runDir,worktreePath!,command,index,options?.phaseSignal?AbortSignal.any([signal,options.phaseSignal]):signal,providerOptions?.onProcessRegistered));
          if(!result.passed)return result.verification;
          return enforceVerificationContract(contract,{approved:true,rejectCategory:'',primaryTargetPaths:observedPaths,failingCommand:null,safeToRetry:false,evidence:result.evidence,pauseSignals:[],stopSignals:[],tokenUsage:0});
        },{awaitAbortedResult:true});
        if(verifyTimeoutMs<=0||checked.timedOut){
          await settlePhase('verify',attempt,checked.elapsedMs,checked.result,true);
          state=await persistTerminalState(runDir,writeOwnedRunState,state,'exhausted',getPhaseTimeoutReason('verify',verifyTimeoutMs));
          return state;
        }
        verification=checked.result;
        await settlePhase('verify',attempt,checked.elapsedMs,verification);
        await assertSavedResultUnmodified(runDir,worktreePath,recovery,state);
        await guardedWriteArtifacts(()=>writeCompletedAttemptArtifacts(runDir,attempt,recovery.plan,null,verification!));
        const decision=verification.approved?'succeeded' as const:'failed' as const;
        state=withFailureCause(transitionRunState(withPathEvidence(state,pathPolicy),decision,verification.approved?'decisive command checks passed':'saved-result-verification-rejected'),
          verification.approved?undefined:rejectionCause(verification.rejectCategory));
        await persistSavedResultCompletion(runDir,state,verification);
        await appendTransitionEvent(runDir,state,`loop_${decision}`,state.stopReason??'');
        await writeOwnedRunState(runDir,state);
        await testCrashPoint('saved-result-terminal-fsynced');
        await heartbeat.assertHeld();
        await cleanupAttemptWorkspaceBestEffort(contract.context.repoPath,worktreePath,runDir,`cleanup after terminal decision ${decision}`);
        return state;
      }
      const continuation = recovery ? {nextPhase:"verify" as const,plan:recovery.plan,execution:recovery.execution && {diffPatch:"",...recovery.execution,
        changedFiles:joined(recovery.execution.changedFiles ?? [],recovery.actualChangedPaths)}} : attempt === 1 ? options?.allowanceContinuation : undefined;
      if (continuation) {
        plan = continuation.plan;
        execution = continuation.execution ?? null;
      }
      // Task setup commands (spec 2026-11-04 §4.4): after the worktree exists (and a continuation's tree is restored into
      // it), before whichever agent phase comes first. Orca spec 2026-12-24-checks-decide §3: setup only prepares, so an
      // attempt goes on after a command that failed; the agent is told, and a red required check names it.
      let setupReport: SetupReport | undefined;
      const setupFor = (): { setup?: SetupReport } => setupReport === undefined || (setupReport.failed.length === 0 && setupReport.putBack.length === 0) ? {} : { setup: setupReport };
      if (contract.context.setupCommands !== undefined) {
        // §8.1: setup writes into the attempt worktree, a side effect.
        await heartbeat.assertHeld();
        const setupStartedAt = Date.now();
        // Spec §4.4 "setup time counts toward the attempt's active time" (fix round 1 ruling): the measured elapsed comes
        // off the remaining time before the first phase, so that phase's timeout sees it.
        const chargeSetup = (): number => {
          const elapsedMs = Math.max(Date.now() - setupStartedAt, 0);
          state = { ...state, budgetSnapshot: { ...state.budgetSnapshot, timeRemainingMs: Math.max(state.budgetSnapshot.timeRemainingMs - elapsedMs, 0) } };
          return elapsedMs;
        };
        let setup: SetupOutcome;
        try {
          setup = await runSetupCommands(contract.context.setupCommands, worktreePath, join(runDir, "attempts", String(attempt)),
            // The attempt's time, not the cap: each command is capped at SETUP_COMMAND_TIMEOUT_MS inside, and a command
            // stopped by this bound instead is out of time (final-review M2 ruling).
            options?.phaseSignal, getPhaseTimeoutMs(contract, state),
            { onProcessRegistered: providerOptions?.onProcessRegistered });
        } catch (error) {
          const elapsedMs = chargeSetup();
          // A handoff during setup (its deadline aborted the command, or a registration found the request latched) ends
          // the way a phase interrupted by a handoff does; anything else is the controller failure below, as for a phase.
          if (isLeaseStopError(error)) throw error;
          if (handoffAborted() || handoffRequested()) {
            await options?.onSetupEnded?.({ attempt, elapsedMs, outcome: "handoff" });
            await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
            const interrupted = handoffAborted();
            return await persistHandoffBoundary(
              interrupted ? "handoff_interrupted" : "handoff_boundary",
              `${interrupted ? "handoff deadline interrupted" : "handoff requested during"} setup in attempt ${attempt}`,
            );
          }
          await options?.onSetupEnded?.({ attempt, elapsedMs, outcome: "error" });
          throw error;
        }
        const setupElapsedMs = chargeSetup();
        await options?.onSetupEnded?.({ attempt, elapsedMs: setupElapsedMs, outcome: setup.ok && setup.failed.length === 0 ? "ok" : "failed" });
        if (!setup.ok) {
          // Final-review M2 ruling: a setup stopped by the attempt's remaining time ends out of time, like a phase that
          // ran out of it. Otherwise the worktree could not be put back to what it was: its base cannot be trusted.
          state = setup.outOfTime === true
            ? await persistTerminalState(runDir, writeOwnedRunState, state, "exhausted", BUDGET_EXHAUSTED_REASON)
            : await persistTerminalState(runDir, writeOwnedRunState, state, "failed", "setup failed",
              { cause: "setup-failed", phase: "setup", retries: 0, detail: causeDetail(setup.detail) });
          await heartbeat.assertHeld();
          await cleanupAttemptWorkspaceBestEffort(contract.context.repoPath, worktreePath, runDir, `cleanup after terminal decision ${state.status}`);
          return state;
        }
        setupReport = { failed: setup.failed, putBack: setup.putBack };
        await writeOwnedRunState(runDir, state);
        // Final-review M1: a handoff requested while setup ran is honoured at this boundary, before any agent phase.
        if (handoffRequested()) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
          return await persistHandoffBoundary("handoff_boundary", `handoff requested after setup in attempt ${attempt}`);
        }
      }
      if (!continuation || continuation.nextPhase === "plan") {
        const planTimeoutMs = getPhaseTimeoutMs(contract, state);
        // §8.1: launching a Claude call is a side effect.
        await heartbeat.assertHeld();
        activePhase = "plan";
        const planNotes = await notesAt("plan", attempt);
        const planOutcome = await runPhaseWithTimeout(planTimeoutMs, (abortSignal, onObservedUsage, idleLedger) =>
          attemptAdapter.plan({ ...buildAttemptContext(contract, state, runDir, attempt, worktreePath, abortSignal, undefined, undefined, options), ...lastFailureContext(), ...noteFor(attempt), ...memoryFor(), ...handoffFor(), ...planNotes, ...setupFor(), onObservedUsage, idleLedger }),
          { awaitAbortedResult: attemptAdapter.awaitAbortedPhaseCleanup === true, liveTokenThreshold: phaseTokenThreshold(), liveCeiling: phaseCeiling() },
        );

        if (handoffAborted()) {
          await settlePhase("plan", attempt, planOutcome.elapsedMs, planOutcome.result);
          return await persistHandoffBoundary("handoff_interrupted", `handoff deadline interrupted plan in attempt ${attempt}`);
        }

        if (planOutcome.timedOut) {
          const planStopTokens = budgetStopTokens(planOutcome);
          await settlePhase("plan", attempt, planOutcome.elapsedMs, planStopTokens === undefined ? undefined : { tokenUsage: planStopTokens }, true);
          const planCeiling = planOutcome.budgetStop?.liveCeiling;
          state = await persistTerminalState(
            runDir,
            writeOwnedRunState,
            planCeiling ? await ceilingStopState(liveCeilingStopOf(planCeiling, "plan", "mid-call"), "plan") : state,
            "exhausted",
            planCeiling ? LIVE_CEILING_STOP_REASON : hasBudgetExceeded(state) ? BUDGET_EXHAUSTED_REASON : getPhaseTimeoutReason("plan", planTimeoutMs),
          );
          // §8.1: removing the worktree is a side effect on a directory a new owner may already
          // be reading.
          await heartbeat.assertHeld();
          await cleanupAttemptWorkspaceBestEffort(
            contract.context.repoPath,
            worktreePath,
            runDir,
            "cleanup after terminal decision exhausted",
          );
          return state;
        }

        plan = planOutcome.result;
        await settlePhase("plan", attempt, planOutcome.elapsedMs, plan);

        if (handoffRequested()) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
          return await persistHandoffBoundary("handoff_boundary", `handoff requested after plan in attempt ${attempt}`);
        }

        if (hasBudgetExceeded(state)) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
          const parked = await parkAllowance("execute");
          if (parked) return parked;
          state = await persistTerminalState(runDir, writeOwnedRunState, state, "exhausted", BUDGET_EXHAUSTED_REASON);
          await heartbeat.assertHeld();
          await cleanupAttemptWorkspaceBestEffort(
            contract.context.repoPath,
            worktreePath,
            runDir,
            "cleanup after terminal decision exhausted",
          );
          return state;
        }

        const ceilingBeforeExecute = boundaryCeilingStop("execute");
        if (ceilingBeforeExecute !== undefined) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
          state = await persistTerminalState(runDir, writeOwnedRunState, await ceilingStopState(ceilingBeforeExecute, "execute"), "exhausted", LIVE_CEILING_STOP_REASON);
          await heartbeat.assertHeld();
          await cleanupAttemptWorkspaceBestEffort(contract.context.repoPath, worktreePath, runDir, "cleanup after terminal decision exhausted");
          return state;
        }
      }
      state = transitionRunState(state, "executing");
      await appendTransitionEvent(runDir, state, "attempt_started", `attempt ${attempt}`);
      await writeOwnedRunState(runDir, state);
      if (continuation?.nextPhase !== "verify") await appendTransitionEvent(runDir, state, "execute_started", `attempt ${attempt}`);

      const executeTimeoutMs = getPhaseTimeoutMs(contract, state);
      // §8.1: launching a Claude call is a side effect.
      await heartbeat.assertHeld();
      activePhase = continuation?.nextPhase === "verify" ? null : "execute";
      const executeNotes = continuation?.nextPhase === "verify" ? {} : await notesAt("execute", attempt);
      const executeOutcome = continuation?.nextPhase === "verify"
        ? { timedOut: false as const, elapsedMs: 0, result: continuation.execution! }
        : await runPhaseWithTimeout(
        executeTimeoutMs,
        (abortSignal, onObservedUsage, idleLedger) => attemptAdapter.execute({ ...buildAttemptContext(contract, state, runDir, attempt, worktreePath, abortSignal, plan, undefined, options), ...lastFailureContext(), ...noteFor(attempt), ...memoryFor(), ...handoffFor(), ...executeNotes, ...setupFor(), onObservedUsage, idleLedger }),
        { awaitAbortedResult: true, liveTokenThreshold: phaseTokenThreshold(), liveCeiling: phaseCeiling() },
      );
      const executeStopTokens = budgetStopTokens(executeOutcome);
      const executeCeiling = executeOutcome.timedOut ? executeOutcome.budgetStop?.liveCeiling : undefined;
      // Spec 2026-12-26-observed-execution-design.md §2.2: from here on, what the attempt changed is what git shows. A
      // worktree git cannot read fails the observation below, which says so.
      await foldAgentCommits(worktreePath).catch(() => undefined);
      const answered = executeOutcome.result ?? null;
      const observedExecution = answered === null ? continuation?.execution ?? null
        : await withObservedChanges(answered, continuation?.nextPhase === "verify", worktreePath, recovery?.originalBase ?? startHead, contract.safetyPolicy.denylistPaths);

      if (executeOutcome.timedOut && isToolRuleViolation(executeOutcome.abortedError)) throw executeOutcome.abortedError;

      if (handoffAborted()) {
        execution = observedExecution;
        await captureResult(attempt, worktreePath, execution);
        if (continuation?.nextPhase !== "verify") await settlePhase("execute", attempt, executeOutcome.elapsedMs, answered);
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
        return await persistHandoffBoundary("handoff_interrupted", `handoff deadline interrupted execute in attempt ${attempt}`);
      }

      let executeUsageAlreadyApplied = continuation?.nextPhase === "verify";

      if (executeOutcome.timedOut) {
        await settlePhase("execute", attempt, executeOutcome.elapsedMs,
          executeStopTokens === undefined ? executeOutcome.result : { ...executeOutcome.result, tokenUsage: executeStopTokens }, executeOutcome.result == null);
        executeUsageAlreadyApplied = true;
        execution = observedExecution;
        await captureResult(attempt, worktreePath, execution);

        if (execution === null) {
          const changedPathsObserved = (await observeWorktree(worktreePath, startHead))?.changedPaths ?? null;
          const executionRecovery = buildExecutionRecovery(
            null,
            changedPathsObserved,
            getExecutionFailureBoundary(state),
            "retained",
          );
          await guardedWriteArtifacts(() => writeAttemptArtifacts(runDir, attempt, {
            plan,
            executionRecovery,
          }));
          await persistBoundaryAnalysis(runDir, state, heartbeat, executionRecovery, options?.onReconciliationWriteAbandoned);
          state = await persistTerminalState(
            runDir,
            writeOwnedRunState,
            executeCeiling ? await ceilingStopState(liveCeilingStopOf(executeCeiling, "execute", "mid-call"), "execute") : state,
            "exhausted",
            executeCeiling ? LIVE_CEILING_STOP_REASON : hasBudgetExceeded(state) ? BUDGET_EXHAUSTED_REASON : getPhaseTimeoutReason("execute", executeTimeoutMs),
            timedOutCallCause(executeOutcome.abortedError),
          );
          await heartbeat.assertHeld();
          const cleanupStatus = await cleanupAttemptWorkspaceWithStatus(
            contract.context.repoPath,
            worktreePath,
            runDir,
            "cleanup after terminal decision exhausted",
          );

          if (cleanupStatus !== executionRecovery.cleanupStatus) {
            await guardedWriteArtifacts(() => writeAttemptArtifacts(runDir, attempt, {
              plan,
              executionRecovery: {
                ...executionRecovery,
                cleanupStatus,
              },
            }));
          }

          return state;
        }
      } else {
        execution = observedExecution;
      }

      if (execution === null && answered !== null) {
        // Git cannot read the worktree: a person looks at it, and what the call spent is booked first.
        if (!executeUsageAlreadyApplied) await settlePhase("execute", attempt, executeOutcome.elapsedMs, answered);
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, null));
        if (handoffRequested()) return await persistHandoffBoundary("handoff_boundary", `handoff requested after execute in attempt ${attempt}`);
        return await persistTerminalState(runDir, writeOwnedRunState, state, "blocked_waiting_human", UNOBSERVABLE.reason);
      }

      if (execution === null) {
        // A8 fix wave 1: forwarded because §9 names both call sites, but recorded honestly — the
        // callback is PROVABLY unreachable through here today, so no fixture can cover this
        // argument. This site passes executionRecovery `undefined`, so buildBoundaryEvidence(null)
        // returns its input-independent empty evidence, evaluateRunBoundary therefore yields
        // `no_progress` rather than `stale_candidate`, and a non-stale_candidate boundary passes
        // `reconciliationRecord: undefined` down — which makes writeBoundaryArtifacts skip the
        // entire abandon block. Measured, not merely reasoned: a probe driving this exact branch
        // with a corrupt owner-transfer.json on disk observed status `no_progress`, zero callback
        // invocations, and no reconciliation write. The gate is the EMPTY `continuitySuspicion` and
        // nothing else: evaluateRunBoundary (stopController.ts) returns `stale_candidate` only for
        // `!observedStrongProgress && continuitySuspicion.length > 0`. TWO edits open that gate, and
        // only the first touches this line: (1) a future edit gives this branch a real
        // `executionRecovery` — every non-null branch of buildBoundaryEvidence returns a NON-EMPTY
        // `continuitySuspicion`; (2) buildBoundaryEvidence's `executionRecovery === null` branch
        // stops returning `continuitySuspicion: []`, which re-opens the abandon block for every
        // recovery-less caller at once, without anyone reading this comment. That branch carries a
        // back-pointer here. Either way the path goes live and needs its own covering test.
        // What is NOT a route, because a previous fix wave claimed it was: persistBoundaryAnalysis's
        // hardcoded `observedStrongProgress: false` and `previous: null`. `input.previous` never
        // reaches a status branch at all (it only fills `strongProgressAt` / `weakProgressAt` in the
        // returned payload), and flipping `observedStrongProgress` to true returns `healthy` — one
        // branch FURTHER from `stale_candidate`, not nearer.
        await persistBoundaryAnalysis(runDir, state, heartbeat, undefined, options?.onReconciliationWriteAbandoned);
        throw new Error("execute phase completed without a result");
      }

      const completedExecution = execution;
      await captureResult(attempt, worktreePath, completedExecution);

      if (!executeUsageAlreadyApplied) {
        await settlePhase("execute", attempt, executeOutcome.elapsedMs, completedExecution);
      }

      if (handoffRequested()) {
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, completedExecution));
        // Actual bypass after execute settlement; optional metadata cannot fabricate verifier entry or charge its clock.
        await captureResult(attempt, worktreePath, completedExecution, undefined, false, true);
        return await persistHandoffBoundary("handoff_boundary", `handoff requested after execute in attempt ${attempt}`);
      }

      if (!recovery && isPartialExecutionResult(completedExecution)) {
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, completedExecution));

        const partialPathPolicy = await judgeAttemptPaths(contract, worktreePath, completedExecution.changedFiles);

        if (partialPathPolicy.humanGateHit) {
          state = await persistTerminalState(
            runDir,
            writeOwnedRunState,
            withPathEvidence(state, partialPathPolicy),
            "blocked_waiting_human",
            partialPathPolicy.reason ?? completedExecution.failureMessage,
          );
          return state;
        }

        // Spec 2026-10-02 crash-resume §5.1 (R-B): claude's own `error` partial that changed files is judged by verify,
        // not thrown away -- the verify phase runs requiredChecks in this worktree. Falls through to the path a complete
        // execution takes, budget check included. Runner-built partials (partialOrigin) and `timeout` keep today's
        // terminal decision.
        const sendToVerify = completedExecution.failureType === "error"
          && completedExecution.partialOrigin === undefined
          && partialPathPolicy.changedCount > 0;
        if (sendToVerify) {
          await appendEvent(runDir, {
            type: "partial_execute_sent_to_verify",
            at: new Date().toISOString(),
            detail: `failureType error, ${partialPathPolicy.changedCount} changed file(s): ${completedExecution.failureMessage}`,
          });
        } else {
          const partialCeiling = executeCeiling ? liveCeilingStopOf(executeCeiling, "execute", "mid-call") : undefined;
          // #478: a resumable ceiling stop ends exhausted whatever the partial says -- Orca's ceiling settle takes only an
          // exhausted stop, and the continuation resumes this execute.
          const partialResumes = partialCeiling !== undefined && resumableCeilingStop(partialCeiling);
          state = await persistTerminalState(
            runDir,
            writeOwnedRunState,
            partialCeiling !== undefined ? await ceilingStopState(partialCeiling, "execute") : state,
            // Activity watchdog (spec 2026-10-21 §2.3): a partial carrying `stalled` is checked before the timeout mapping --
            // a stall is a transient fault, not a spent budget.
            partialResumes ? "exhausted" : attachedCause(completedExecution)?.classification.cause === "stalled" || completedExecution.failureType !== "timeout" ? "failed" : "exhausted",
            // Live token threshold (issue #225): the claude runner's partial after a budget stop says SIGTERM; the run says budget.
            executeCeiling ? LIVE_CEILING_STOP_REASON : executeStopTokens === undefined ? completedExecution.failureMessage : BUDGET_EXHAUSTED_REASON,
            // Spec §5 row 2: the cause the adapter attached to its runner-built partial.
            attachedCause(completedExecution) === undefined ? undefined : phaseCause(completedExecution, "execute"),
          );

          await heartbeat.assertHeld();
          await cleanupAttemptWorkspaceBestEffort(
            contract.context.repoPath,
            worktreePath,
            runDir,
            `cleanup after partial execute ${completedExecution.failureType}`,
          );
          return state;
        }
      }

      const pathPolicy = await judgeAttemptPaths(contract, worktreePath, completedExecution.changedFiles);

      if (pathPolicy.humanGateHit) {
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, completedExecution));
        state = await persistTerminalState(
          runDir,
          writeOwnedRunState,
          withPathEvidence(state, pathPolicy),
          "blocked_waiting_human",
          pathPolicy.reason ?? "human gate or denylist hit",
        );
        return state;
      }

      const ceilingBeforeVerify = executeCeiling ? liveCeilingStopOf(executeCeiling, "execute", "mid-call") : boundaryCeilingStop("verify");
      if (hasBudgetExceeded(state) || ceilingBeforeVerify !== undefined) {
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, completedExecution));
        const parked = isPartialExecutionResult(completedExecution) || ceilingBeforeVerify !== undefined ? null : await parkAllowance("verify");
        if (parked) return parked;
        // Exhausted-attempt recovery: the only moment the attempt tree and the provider's own call evidence are both
        // still here and the verifier has provably not entered. A partial result and a missing capture stay ineligible.
        if (options?.exhaustedCompletionCapture && options.taskResultInput?.work.kind === "loop" && !isPartialExecutionResult(completedExecution)) {
          await guardedWriteArtifacts(() => captureExhaustedCompletion({
            input: options.taskResultInput!, runDir, worktreePath: worktreePath!, attempt,
            attemptStartHead: attemptStartHead!, resolvedBase: resolvedSourceBase,
            runtimeContract: contract, actualConfig: options.exhaustedCompletionCapture!.config,
            execution: completedExecution, planPath: join(runDir, "attempts", String(attempt), "plan.json"),
            assertHeld: () => heartbeat.assertHeld(),
          }).then(() => undefined));
        }
        state = ceilingBeforeVerify === undefined
          ? await persistTerminalState(runDir, writeOwnedRunState, state, "exhausted", BUDGET_EXHAUSTED_REASON)
          : await persistTerminalState(runDir, writeOwnedRunState,
            await ceilingStopState(ceilingBeforeVerify, isPartialExecutionResult(completedExecution) ? "execute" : "verify"), "exhausted", LIVE_CEILING_STOP_REASON);
        await heartbeat.assertHeld();
        await cleanupAttemptWorkspaceBestEffort(
          contract.context.repoPath,
          worktreePath,
          runDir,
          "cleanup after terminal decision exhausted",
        );
        return state;
      }

      state = transitionRunState(state, "verifying");
      await appendTransitionEvent(runDir, state, "execution_finished", `attempt ${attempt}`);
      await writeOwnedRunState(runDir, state);

      const verifyTimeoutMs = getPhaseTimeoutMs(contract, state);
      // §8.1: launching a Claude call is a side effect. runVerification also shells out to the
      // contract's required checks inside the attempt worktree, which is one too.
      await heartbeat.assertHeld();
      if(recovery){
        await testCrashPoint("saved-result-before-entry");
        state=await enterSavedResultVerification(runDir,worktreePath,recovery,state);
        await writeOwnedRunState(runDir,state);
      }
      verifierEntered = true;
      activePhase = "verify";
      let startedCapture = Promise.resolve();
      let startedCaptureError: unknown = null;
      const flushStartedCapture = async (): Promise<void> => {
        await startedCapture;
        if (startedCaptureError !== null) throw startedCaptureError;
      };
      let verifyOutcome: PhaseOutcome<VerificationResult>;
      try {
        verifyOutcome = await runPhaseWithTimeout(verifyTimeoutMs, (abortSignal, onObservedUsage, idleLedger) =>
          runVerification(
            contract,
            attemptAdapter,
            {...buildAttemptContext(contract, state, runDir, attempt, worktreePath, abortSignal, plan, completedExecution, providerOptions),...(recovery?{savedExecution:{originalBase:recovery.originalBase,candidateHead:recovery.snapshot.head,changedPaths:recovery.actualChangedPaths}}:{}),onObservedUsage,idleLedger},
            plan,
            completedExecution,
            options?.taskResultInput === undefined ? undefined : () => {
              // This is actual verification entry. Metadata queues independently of the measured operation.
              startedCapture = captureResult(attempt, worktreePath!, completedExecution, undefined, true)
                .catch((error: unknown) => { startedCaptureError = error; });
            },
            recovery ? (command,index)=>runSavedResultCheck(runDir,worktreePath!,command,index,options?.phaseSignal ? AbortSignal.any([abortSignal,options.phaseSignal]) : abortSignal,providerOptions?.onProcessRegistered) : undefined,
            recovery ? ()=>assertSavedResultUnmodified(runDir,worktreePath!,recovery,state) : undefined,
            attempt + inheritedAttempts === 1 && recovery === undefined,
            () => notesAt("verify", attempt),
          ),
          { awaitAbortedResult: recovery !== undefined || attemptAdapter.awaitAbortedPhaseCleanup === true, liveTokenThreshold: phaseTokenThreshold(), liveCeiling: phaseCeiling() },
        );
      } catch (error) {
        if (error instanceof PhaseExecutionError) {
          // Settle measured failure before optional I/O, retaining verify attribution for the outer handler.
          // Its duplicate settlement is suppressed by settledPhases without losing failure/handoff context.
          await settlePhase(
            "verify",
            attempt,
            error.elapsedMs,
            error.tokenUsage === null ? undefined : { tokenUsage: error.tokenUsage },
            true,
            true,
          );
        }
        await startedCapture;
        if (startedCaptureError !== null) throw startedCaptureError;
        throw error;
      }

      if (handoffAborted() && !(recovery && verifyOutcome.timedOut)) {
        await settlePhase("verify", attempt, verifyOutcome.elapsedMs, verifyOutcome.result);
        await flushStartedCapture();
        if(recovery)await assertSavedResultUnmodified(runDir,worktreePath,recovery,state);
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, completedExecution));
        return await persistHandoffBoundary("handoff_interrupted", `handoff deadline interrupted verify in attempt ${attempt}`);
      }

      if (verifyOutcome.timedOut) {
        const verifyStopTokens = budgetStopTokens(verifyOutcome);
        const timeoutUsage=verifyStopTokens !== undefined ? {tokenUsage:verifyStopTokens} : recovery ? verifyOutcome.result ?? (verifyOutcome.abortedError instanceof PhaseExecutionError && verifyOutcome.abortedError.tokenUsage!==null ? {tokenUsage:verifyOutcome.abortedError.tokenUsage}:undefined) : undefined;
        await settlePhase("verify", attempt, verifyOutcome.elapsedMs,timeoutUsage,true);
        await flushStartedCapture();
        if(recovery)await assertSavedResultUnmodified(runDir,worktreePath,recovery,state);
        await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, completedExecution));
        const verifyCeiling = verifyOutcome.budgetStop?.liveCeiling;
        state = await persistTerminalState(
          runDir,
          writeOwnedRunState,
          verifyCeiling ? await ceilingStopState(liveCeilingStopOf(verifyCeiling, "verify", "mid-call"), "verify") : state,
          "exhausted",
          verifyCeiling ? LIVE_CEILING_STOP_REASON : hasBudgetExceeded(state) ? BUDGET_EXHAUSTED_REASON : getPhaseTimeoutReason("verify", verifyTimeoutMs),
        );
        await heartbeat.assertHeld();
        await cleanupAttemptWorkspaceBestEffort(
          contract.context.repoPath,
          worktreePath,
          runDir,
          "cleanup after terminal decision exhausted",
        );
        return state;
      }

      if(recovery)await testCrashPoint("saved-result-verifier-returned");
      verification = withFailedSetup(verifyOutcome.result, setupReport);
      await settlePhase("verify", attempt, verifyOutcome.elapsedMs, verification);
      if(recovery)await testCrashPoint("saved-result-usage-settled");
      await flushStartedCapture();
      if(recovery)await assertSavedResultUnmodified(runDir,worktreePath,recovery,state);
      // Captured because the guard's closure widens the `verification` let back to `| null`.
      const completedVerification = verification;
      await captureResult(attempt, worktreePath, completedExecution, completedVerification);
      await guardedWriteArtifacts(() =>
        writeCompletedAttemptArtifacts(runDir, attempt, plan, execution, completedVerification),
      );

      if (handoffRequested()) {
        return await persistHandoffBoundary("handoff_boundary", `handoff requested after verify in attempt ${attempt}`);
      }

      // The commit takes what verify left too, so the paths are observed and judged again right before the decision (multi-repo
      // review M3; every worktree since spec 2026-12-26-observed-execution-design.md §2.2). A saved result was just checked, and a
      // rejected attempt lands nothing: what a check left behind does not take its retry away.
      const judgeAgain = !recovery && verification.approved;
      const beforePublish = judgeAgain ? await observeWorktree(worktreePath, startHead) : null;
      const finalPolicy = !judgeAgain ? pathPolicy : beforePublish === null ? UNOBSERVABLE
        : await judgeAttemptPaths(contract, worktreePath, joined(completedExecution.changedFiles, beforePublish.changedPaths));
      const humanGateHit =
        finalPolicy.humanGateHit ||
        verification.pauseSignals.some((signal) => contract.escalationAndExit.pauseOn.includes(signal));
      const matchedStopSignal = getMatchedStopSignal(contract, verification.stopSignals);

      let decision: StopDecision = humanGateHit
        ? { kind: "blocked_waiting_human", reason: finalPolicy.reason ?? "human gate or denylist hit" }
        : matchedStopSignal !== null
          ? { kind: "cancelled", reason: `stopOn signal matched: ${matchedStopSignal}` }
          : evaluateStopDecision({
              humanCancelled: false,
              successSatisfied: verification.approved,
              humanGateHit: false,
              attemptNumber: attempt + inheritedAttempts,
              maxAttempts: contract.executionPolicy.maxAttempts + inheritedAttempts,
              budgetExceeded: hasBudgetExceeded(state),
              recentFailures: state.recentFailures,
              verifier: verification,
            });

      if(recovery && decision.kind === "retryable")decision={kind:"failed",reason:"saved-result-verification-rejected"};

      if (decision.kind === "exhausted" && !humanGateHit && matchedStopSignal === null) {
        const retry = evaluateStopDecision({
          humanCancelled: false, successSatisfied: verification.approved, humanGateHit: false,
          attemptNumber: attempt + inheritedAttempts,
          maxAttempts: contract.executionPolicy.maxAttempts + inheritedAttempts,
          budgetExceeded: state.budgetSnapshot.timeRemainingMs === 0,
          recentFailures: state.recentFailures, verifier: verification,
        });
        if (retry.kind === "retryable") {
          const parked = await parkAllowance("plan", { rejectCategory: verification.rejectCategory,
            primaryTargetPaths: verification.primaryTargetPaths, failingCommand: verification.failingCommand });
          if (parked) return parked;
        }
      }

      if (decision.kind === "retryable") {
        const failure: FailureFingerprint = {
          rejectCategory: verification.rejectCategory,
          primaryTargetPaths: verification.primaryTargetPaths,
          failingCommand: verification.failingCommand,
        };
        lastRejectionEvidence = verification.evidence;
        state = {
          ...transitionRunState(
            {
              ...state,
              recentFailures: [...state.recentFailures, failure],
            },
            "planning",
            decision.reason,
          ),
        };
        await appendTransitionEvent(runDir, state, "verification_rejected", decision.reason);
        await writeOwnedRunState(runDir, state);

        await heartbeat.assertHeld();

        try {
          await cleanupAttemptWorkspaceOrThrow(
            contract.context.repoPath,
            worktreePath,
            runDir,
            "cleanup after verification rejected",
          );
        } catch (error) {
          // Spec §5: a cleanup failure after a rejection is the controller-failure path (row 3) ⇒ unknown, not row 1.
          state = withFailureCause(transitionRunState(state, "failed", String(error)), undefined);
          await appendTransitionEvent(runDir, state, "attempt_failed", String(error));
          await writeOwnedRunState(runDir, state);
          await heartbeat.assertHeld();
          await cleanupAttemptWorkspaceBestEffort(
            contract.context.repoPath,
            worktreePath,
            runDir,
            "cleanup after retry cleanup failure",
          );
          return state;
        }

        // §8: the same stop, checked again here because this phase boundary can be minutes
        // away from the top of the loop — the periodic heartbeat timer, not just the
        // top-of-loop affirmNow() call, can be what discovers the loss during that gap.
        if (leaseLoss.lost !== null) {
          return await persistTerminalState(runDir, writeOwnedRunState, state, "cancelled", "lease_lost");
        }

        continue;
      }

      // Spec §5 row 1: a rejection that ends the run (failed / exhausted, or the human gate the stop rules raised for it)
      // records the rejection's category. A path-policy/pause gate or a stopOn cancel is not a failure (row 6).
      const rejectionEnded = !verification.approved && !humanGateHit && matchedStopSignal === null
        && (decision.kind === "failed" || decision.kind === "exhausted" || decision.kind === "blocked_waiting_human");
      const terminalCause = rejectionEnded ? rejectionCause(verification.rejectCategory) : undefined;
      if(recovery){
        await assertSavedResultUnmodified(runDir,worktreePath,recovery,state);
        const terminal=withFailureCause(transitionRunState(withPathEvidence(state, finalPolicy),decision.kind,decision.reason),terminalCause);
        await persistSavedResultCompletion(runDir,terminal,verification);
        state=terminal;
        await appendTransitionEvent(runDir,state,`loop_${decision.kind}`,decision.reason);
        await writeOwnedRunState(runDir,state);
        await testCrashPoint("saved-result-terminal-fsynced");
      } else state = await persistTerminalState(runDir, writeOwnedRunState, withPathEvidence(state, finalPolicy), decision.kind, decision.reason, terminalCause);

      if (decision.kind !== "blocked_waiting_human") {
        await heartbeat.assertHeld();
        await cleanupAttemptWorkspaceBestEffort(
          contract.context.repoPath,
          worktreePath,
          runDir,
          `cleanup after terminal decision ${decision.kind}`,
        );
      }

      return state;
    } catch (error) {
      // Task B1 / L3 §5.3, option (a): a stopped heartbeat abandons the attempt in place exactly
      // as a refused lease does — no cleanup, no boundary write, no phase usage — but it must NOT
      // terminate the run. Deliberately its OWN branch, ordered ahead of isLeaseStopError rather
      // than folded into it: that branch persists "cancelled", and nothing in this codebase leads
      // back out of a terminal status (resume, sweep and runLoop all refuse one), so routing a
      // stop signal there would end the run permanently on a signal that means only "this process
      // is done acting". It is also ahead of the generic failure handling below, which would
      // otherwise transition to "failed" — a stop is not an attempt failure.
      //
      // The writeRunState is not redundant with the one at the top of the loop. §5.4's stop point
      // sits there, where the returned state is byte-identical to disk; this branch fires
      // mid-attempt, where `state` may have been advanced by applyPhaseUsage since that write.
      // Without it the returned state and the persisted one disagree and the claim that this is
      // structurally the same stop as §5.4's is false.
      if (error instanceof RunHeartbeatStoppedError) {
        await appendEvent(runDir, {
          type: "heartbeat_stopped",
          at: new Date().toISOString(),
          detail: String(error),
        });
        await writeOwnedRunState(runDir, state);
        return state;
      }

      // Human ruling 114 (I-3(a)). An owner-transfer lock nothing can be attributed to reaches here
      // from the ownership read, through the catch human ruling 111 narrowed. It is routed ONCE,
      // here, rather than at each readOwnerRecord call site: one of those sites sits inside the
      // catch that just contained this same class, and catching it there would take that
      // containment apart.
      //
      // Contained exactly as the transfer path contains it -- an abandonment, not an attempt
      // failure. Nothing was attempted and nothing was rejected; a lock is stuck, and only
      // `ccloop unlock` moves it. MEASURED before this branch existed, from the criterion in
      // leaseLifecycle.integration.test.ts: the run ended `failed` with an `attempt_failed` event,
      // fingerprinting an attempt that never ran. Deliberately NOT a new event type, for the
      // reason the transfer path already recorded: this stream already names "a transfer blocked
      // by a lock", and a second type would split every consumer of it.
      //
      // The writeOwnedRunState mirrors the RunHeartbeatStoppedError branch above, whose comment
      // gives the reason: this branch fires mid-attempt, where `state` may have been advanced by
      // applyPhaseUsage since the loop's own write.
      //
      // Human ruling 118: that reason is INHERITED, NOT DEMONSTRATED HERE. Mutation M8 deleted
      // this line and the criterion below stayed green -- on the path that criterion walks, the
      // returned state and the persisted one already agree, so nothing in this package pins this
      // write. Kept for parity with the sibling branch rather than removed, and said out loud so
      // the next reader does not mistake an unpinned line for a proven one.
      if (error instanceof OwnerTransferLockUnattributableError) {
        if (!recordedContentions.has(error)) {
          await appendEvent(runDir, {
            type: "owner_transfer_contended",
            at: new Date().toISOString(),
            detail: `owner transfer recovery blocked: ${String(error)}`,
          });
        }
        await writeOwnedRunState(runDir, state);
        return state;
      }

      // *** ERRATUM (ls lock visibility, HUMAN RULING 133) -- both paragraphs above (ruling 114 and
      // ruling 118) are kept verbatim and still apply to this sibling class: it is routed here, once,
      // for the same reason, and contained the same way -- an abandonment, not an attempt failure.
      // The writeOwnedRunState line is NOT inherited as unpinned this time: ruling 118 found it
      // unobservable only because that criterion compares `status` and `attemptsUsed`, neither of
      // which applyPhaseUsage touches. Task 4's criterion for this branch adds a comparison of
      // `budgetSnapshot.timeRemainingMs` instead, on a fixture where settlePhase's phase-usage
      // update runs before this branch's persistBoundaryAnalysis call -- so the returned state
      // really does diverge from the last disk write, and deleting this line (mutation M4-4) is
      // caught by that comparison. ***
      if (error instanceof OwnerTransferLockLivenessUndeterminedError) {
        if (!recordedContentions.has(error)) {
          await appendEvent(runDir, {
            type: "owner_transfer_contended",
            at: new Date().toISOString(),
            detail: `owner transfer recovery blocked: ${String(error)}`,
          });
        }
        await writeOwnedRunState(runDir, state);
        return state;
      }

      // §8.1: the side effect was skipped and the attempt is abandoned IN PLACE. No further
      // side effect of this attempt is attempted, including its worktree cleanup — cleanup
      // is itself a side effect on a worktree the new owner may already be reading, and
      // this process has just lost the authority to touch it. The residual worktree is left
      // for the new owner, whose resume path already cleans up residual worktrees. This
      // returns before the generic failure handling below on purpose: a refused lease is not
      // an attempt failure, so it must not be fingerprinted, boundary-analysed or
      // transitioned to "failed".
      if (isLeaseStopError(error)) {
        // A guard that fired after this attempt had already persisted a terminal decision
        // blocked only the cleanup that follows it: the run has already stopped, and
        // re-deciding it as "cancelled" would be an illegal transition out of a terminal
        // status as well as another write to a run this process no longer owns.
        return isTerminalRunStatus(state.status)
          ? state
          : await persistTerminalState(runDir, writeOwnedRunState, state, "cancelled", error.stopReason);
      }

      let failureReason = error instanceof PhaseExecutionError ? error.message : String(error);
      let recoveryRefusal=false;
      // Spec §5 row 3: a phase exception records the adapter's classified cause, else unknown.
      const exceptionCause = error instanceof PhaseExecutionError && error.attached !== undefined
        ? { cause: error.attached.classification.cause, phase: activePhase === "plan" || activePhase === "execute" || activePhase === "verify" ? activePhase : null,
          retries: error.attached.retries, detail: error.attached.classification.detail,
          // Issue #215: observedTokensOf answers 0 only when the runner proved nothing could have been spent.
          ...(error.tokenUsage === 0 ? { usageKnownZero: true as const } : {}) } satisfies RunFailureCauseV1
        : undefined;

      if (error instanceof PhaseExecutionError) {
        const failedPhase = activePhase;
        if (activePhase !== null) {
          await settlePhase(activePhase, attempt, error.elapsedMs, error.tokenUsage === null ? undefined : { tokenUsage: error.tokenUsage, ...(error.formatFailure ? {usageEvidence:error.formatFailure.usageEvidence,modelUsage:error.formatFailure.modelUsage} : {}) }, true);
        }

        if(recovery && verifierEntered && worktreePath && state.savedResult?.entry){
          try{await assertSavedResultUnmodified(runDir,worktreePath,recovery,state);}catch(refusal){failureReason=String(refusal);recoveryRefusal=true;}
        }

        if (failedPhase === "execute" && error.ompFormatFailure && ompCapture && options?.taskResultInput && worktreePath && attemptStartHead && !handoffAborted() && !handoffRequested()) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir,attempt,plan,execution));
          await heartbeat.runExclusive(() => captureOmpWithoutFinal({input:options.taskResultInput!,runDir,worktreePath:worktreePath!,attempt,attemptStartHead:attemptStartHead!,resolvedBase:resolvedSourceBase,runtimeContract:contract,actualConfig:ompCapture.config,observedTokens:error.ompFormatFailure!.observedTokens,normalization:error.ompFormatFailure!.normalization,verifierEntered,assertHeld:()=>heartbeat.assertHeld()}));
        }
        if (failedPhase === "execute" && error.formatFailure && formatCapture && options?.taskResultInput && worktreePath && attemptStartHead && !handoffAborted() && !handoffRequested()) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
          await heartbeat.runExclusive(() => captureExecutionFormatFailure({input:options.taskResultInput!,runDir,worktreePath:worktreePath!,attempt,attemptStartHead:attemptStartHead!,resolvedBase:resolvedSourceBase,runtimeContract:contract,actualConfig:formatCapture!.config,failure:error.formatFailure!,verifierEntered,assertHeld:()=>heartbeat.assertHeld()}));
        }

        if (!recoveryRefusal && !isCodexSkillFailure(error) && !isToolRuleViolation(error) && (handoffAborted() || handoffRequested())) {
          await guardedWriteArtifacts(() => writeCompletedAttemptArtifacts(runDir, attempt, plan, execution));
          const interrupted = handoffAborted();
          return await persistHandoffBoundary(
            interrupted ? "handoff_interrupted" : "handoff_boundary",
            `${interrupted ? "handoff deadline interrupted" : "handoff requested during"} ${failedPhase ?? "phase"} in attempt ${attempt}`,
          );
        }

        if (!isCodexSkillFailure(error) && execution !== null && isPartialExecutionResult(execution)) {
          await writeCompletedAttemptArtifacts(runDir, attempt, plan, execution);
          const partialPathPolicy = await judgeAttemptPaths(contract, worktreePath, execution.changedFiles);

          if (partialPathPolicy.humanGateHit) {
            state = await persistTerminalState(
              runDir,
              writeOwnedRunState,
              withPathEvidence(state, partialPathPolicy),
              "blocked_waiting_human",
              partialPathPolicy.reason ?? execution.failureMessage,
            );
            return state;
          }
        }
      }

      if (state.status !== "failed") {
        state = withFailureCause(transitionRunState(state, "failed", failureReason), recoveryRefusal ? undefined : exceptionCause);
        await appendTransitionEvent(runDir, state, "attempt_failed", failureReason);
        await writeOwnedRunState(runDir, state);
      }

      if (worktreePath !== null) {
        await cleanupAttemptWorkspaceBestEffort(
          contract.context.repoPath,
          worktreePath,
          runDir,
          "cleanup after controller failure",
          () => heartbeat.assertHeld(),
        );
      }

      return state;
    }
  }
}
