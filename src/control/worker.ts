import {assertSavedResultCompletionCandidate,assertSavedResultDelivery} from "../controller/verifySavedResult.js";
import {createOwnedRunStateWriter} from "../controller/ownedRunStateWriter.js";
import {loadSavedResultRecovery} from "./savedResultRecovery.js";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseMaterializedAgentConfig,agentConfigHash } from "../agents/materialize.js";
import { getDescriptor } from "../agents/registry.js";
import { AgentError, type MaterializedAgentConfigV1 } from "../agents/types.js";
import { createStopRequestSignal, runLoop } from "../controller/runLoop.js";
import { isTerminalRunStatus } from "../state/stateMachine.js";
import { atomicReplacePrivateFile, readPrivateFile } from "./paths.js";
import { appendUsageObservation, captureKnownWorkUsageLedger, readUsageEvents, reconciledByModel, type ModelUsageV1 } from "./usage.js";
import { canonicalJson, ControlProtocolError, isLoopEnvelope, parseControlRequest, type HandoffRequestV1, type StartEnvelopeV3 } from "./protocol.js";
import { createLiveCeilingWatch, readLiveCeilingOptional, writeLiveCeiling } from "./liveCeilingFile.js";
import { liveNoteInbox } from "./liveNotes.js";
import type { LiveCeiling } from "../budget/liveCeiling.js";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { recordAttemptEnd } from "./attemptRecord.js";
import { prepareContinuationContract, readAllowanceContinuation } from "./materialize.js";
import {
  buildHandoffPacket,
  isCeilingContinuation,
  persistHandoffCandidate,
  readHandoffRequestOptional,
} from "./handoff.js";
import {
  claimAcceptedWorker,
  sealAcceptedWorker,
} from "./store.js";
import { readProcessStartedAt } from "./workerLauncher.js";
import { recordCompletedPhase } from "./stopProof.js";
import { testCrashPoint } from "./testCrashPoint.js";
import { STEADY_POLL_MS } from "./steadyPoll.js";
import { materializeExtraResultRepositories, materializeResultRepository } from "./resultRepository.js";
import { runSingleCall } from "./singleCall.js";
import { registerAttemptRefNamespace } from "../workspace/worktreeManager.js";
import { finalizeExhaustedCandidate } from "../controller/exhaustedCompletion.js";
import {finalizeOmpWithoutFinal} from "../controller/ompWithoutFinal.js";
import { appendEvent } from "../persistence/fileStore.js";
import { codexConfigTomlPath, readCodexNetworkAccess } from "../agents/codexNetworkConfig.js";
import { buildToolRulesReport, writeToolRulesReport } from "./toolRulesReport.js";

interface ManagedProcessV1 {
  pid: number;
  pgid: number;
  startedAt: string;
  phase: string;
  registeredAt: string;
}

/**
 * Orca accounts plan B2 (2026-10-07): the run's per-model breakdown, kept beside the worker's cumulative tokens. Called
 * for each settled phase whose tokenUsage is known; answers the breakdown to put on that phase's event, or undefined.
 * A phase that spent tokens without a breakdown makes it unknown for the rest of the run: that share cannot be
 * recovered, so no later breakdown is trusted, even one whose totals happen to agree. So does a phase whose breakdown
 * does not add up to its own tokenUsage.
 */
const CUMULATIVE_DETAIL = ["reasoning", "cacheWrite5m", "cacheWrite1h", "requests"] as const;

export function createByModelAccumulator(): {
  settle(tokenUsage: number, modelUsage: ModelUsageV1[] | undefined, cumulativeTokens: number): ModelUsageV1[] | undefined;
} {
  let byModel: Map<string, ModelUsageV1> | null = new Map();
  const absent = new Map<string, Set<(typeof CUMULATIVE_DETAIL)[number]>>();
  return {
    settle(tokenUsage, modelUsage, cumulativeTokens) {
      if (byModel === null) return undefined;
      if (modelUsage === undefined) {
        if (tokenUsage > 0) byModel = null;
      } else if (reconciledByModel(modelUsage, tokenUsage) === undefined) {
        // Final fix wave (partB-final-review Minor 1): this phase's split is wrong; a later opposite error could make the
        // run total agree again, so the breakdown stops here as for a phase with no breakdown.
        byModel = null;
      } else {
        for (const entry of modelUsage) {
          const prior = byModel.get(entry.model);
          const next: ModelUsageV1 = {
            model: entry.model,
            input: (prior?.input ?? 0) + entry.input,
            output: (prior?.output ?? 0) + entry.output,
            cacheRead: (prior?.cacheRead ?? 0) + entry.cacheRead,
            cacheWrite: (prior?.cacheWrite ?? 0) + entry.cacheWrite,
          };
          // Orca raw usage detail §8.4: a cumulative sub-part, once a phase spent on this model without it, stays absent
          // for the rest of the run (per field, per model): a later sum would look measured while missing that share.
          let gone = absent.get(entry.model);
          for (const field of CUMULATIVE_DETAIL) {
            if (gone?.has(field)) continue;
            const value = entry[field];
            if (value === undefined) {
              if (gone === undefined) absent.set(entry.model, (gone = new Set()));
              gone.add(field);
            } else next[field] = (prior?.[field] ?? 0) + value;
          }
          byModel.set(entry.model, next);
        }
      }
      if (byModel === null) return undefined;
      // §8.5: maxRequestInput is this phase's own, never summed: a model this phase did not use has none on its event.
      const phaseMax = new Map((modelUsage ?? []).flatMap((entry) => entry.maxRequestInput === undefined ? [] : [[entry.model, entry.maxRequestInput] as const]));
      const entries = [...byModel.values()]
        .map((entry) => { const max = phaseMax.get(entry.model); return max === undefined ? { ...entry } : { ...entry, maxRequestInput: max }; })
        .sort((left, right) => (left.model < right.model ? -1 : left.model > right.model ? 1 : 0));
      return reconciledByModel(entries, cumulativeTokens);
    },
  };
}

function flag(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  const value = index < 0 ? undefined : argv[index + 1];
  if (value === undefined) throw new Error(`missing ${name}`);
  return value;
}

async function readJson(sourceDir: string, name: string): Promise<unknown> {
  try {
    return JSON.parse((await readPrivateFile(sourceDir, join(sourceDir, "control", name))).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`control-${name.replace(/\.json$/, "")}-invalid`);
    throw error;
  }
}

async function registerProcess(
  sourceDir: string,
  process: Omit<ManagedProcessV1, "registeredAt">,
): Promise<void> {
  const target = join(sourceDir, "control", "processes.json");
  let existing: ManagedProcessV1[] = [];
  try {
    const raw = await readJson(sourceDir, "processes.json");
    if (!Array.isArray(raw)) throw new Error("control-processes-invalid");
    existing = raw as ManagedProcessV1[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const next = [...existing, { ...process, registeredAt: new Date().toISOString() }];
  await atomicReplacePrivateFile(sourceDir, target, Buffer.from(`${canonicalJson(next)}\n`));
}

async function initializeProcessRegistry(sourceDir: string): Promise<void> {
  try {
    const raw = await readJson(sourceDir, "processes.json");
    if (!Array.isArray(raw)) throw new Error("control-processes-invalid");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await atomicReplacePrivateFile(
      sourceDir,
      join(sourceDir, "control", "processes.json"),
      Buffer.from("[]\n"),
    );
  }
}

async function recordWorkerError(sourceDir: string, error: unknown): Promise<void> {
  const target = join(sourceDir, "control", "worker-error.json");
  await atomicReplacePrivateFile(
    sourceDir,
    target,
    Buffer.from(`${canonicalJson({ failedAt: new Date().toISOString(), message: error instanceof Error ? error.message : String(error) })}\n`),
  );
}

/**
 * Saved-result capture of an execute format failure: codex only. Orca tester issue 122 (session 3cfc2e73): capture and
 * recovery assume the `--output-schema` wire (recovery compares schema.json and re-runs verify with that flag), so an
 * installation with `structuredOutput: "prompt"` captures nothing, as omp; its runs keep the plain failed outcome.
 */
export function executionFormatCaptureFor(config: MaterializedAgentConfigV1): { config: MaterializedAgentConfigV1 } | undefined {
  return config.kind === "codex" && config.installation.structuredOutput !== "prompt" ? { config } : undefined;
}

/**
 * Live token ceiling (Orca tester follow-up G part 2): seeds the run's ceiling file from the envelope unless Orca already
 * wrote a newer revision, then watches it. A failed read is one run event per streak, once the run's event log exists.
 */
async function startLiveCeilingWatch(sourceDir: string, runDir: string, seed: LiveCeiling, assertSourceOurs: () => Promise<void>): Promise<ReturnType<typeof createLiveCeilingWatch>> {
  try {
    await writeLiveCeiling(sourceDir, seed);
  } catch (error) {
    if (!(error instanceof ControlProtocolError && error.code === "control-live-ceiling-stale")) throw error;
  }
  return createLiveCeilingWatch(sourceDir, await readLiveCeilingOptional(sourceDir) ?? seed, async (error) => {
    await assertSourceOurs();
    if (existsSync(join(runDir, "events.jsonl"))) await appendEvent(runDir, { type: "live_ceiling_read_failed", at: new Date().toISOString(), detail: String(error) });
  });
}

/** Live notes (Orca follow-up G Part 5): the run's inbox; a saved-result recovery builds no prompt, so it takes none. */
export function liveNotesFor(envelope: StartEnvelopeV3): { liveNotes?: ReturnType<typeof liveNoteInbox> } {
  return envelope.mode === undefined ? { liveNotes: liveNoteInbox(envelope.work.sourceDir) } : {};
}

/**
 * Orca #644 R9-1: the source directory a worker was started for, as a device and inode, or null once it is gone. The
 * handoff-request watcher compares it on every poll: a removed directory read as "no request yet" forever (34 workers were
 * found polling removed test roots for up to six days), and a directory replaced at the same path is not this run's.
 */
async function sourceDirIdentity(sourceDir: string): Promise<string | null> {
  try {
    const found = await stat(sourceDir);
    return `${found.dev}:${found.ino}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

export interface ControlWorkerOptions {
  /**
   * Called once when the worker first finds its source directory gone or no longer the one it started in; the run is
   * then stopped. The process entry point uses it to bound the exit: a phase that does not answer its abort cannot keep it alive.
   */
  onSourceGone?: () => void;
}

/** How long a worker whose source directory went away may take to unwind before its process exits anyway. */
export const SOURCE_GONE_EXIT_GRACE_MS = 1_500;

export async function runControlWorker(argv: string[], options: ControlWorkerOptions = {}): Promise<void> {
  const sourceDir = flag(argv, "--source-dir");
  const executionId = flag(argv, "--execution-id");
  const nonce = flag(argv, "--nonce");
  const startedAt = await readProcessStartedAt(process.pid);
  if (startedAt === null) throw new Error("control-worker-identity-unavailable");
  const sourceIdentity = await sourceDirIdentity(sourceDir);
  if (sourceIdentity === null) {
    options.onSourceGone?.();
    throw new Error("control-source-dir-gone");
  }
  const claimed = await claimAcceptedWorker(sourceDir, {
    executionId,
    nonce,
    pid: process.pid,
    startedAt,
  });
  if (!claimed) throw new Error("control-worker-claim-lost");
  await testCrashPoint("worker-claimed");

  let sealed = false;
  let liveCeilingWatch: ReturnType<typeof createLiveCeilingWatch> | undefined;
  // Orca #644: the handoff-request watcher polls on a timer, so whatever ends the worker must stop it -- a failure too.
  // Only the settle paths stopped it before, and a run that threw left the worker polling (a deleted source directory
  // reads as "no request yet") and alive forever.
  let stopWatcher = async (): Promise<void> => undefined;
  const stopRequested = createStopRequestSignal();
  const phaseAbort = new AbortController();
  // Orca #644 R9-1: set when the source directory went away; nothing more is written there (it may be someone else's).
  let sourceGone = false;
  // Checked again before each of the worker's own writes into the source directory: the run can settle a phase between
  // two watcher polls, and its usage write would land in a directory that replaced this one (measured: it did).
  const assertSourceOurs = async (): Promise<void> => {
    if (!sourceGone && await sourceDirIdentity(sourceDir) === sourceIdentity && !sourceGone) return;
    if (!sourceGone) {
      sourceGone = true;
      stopRequested.requested = true;
      phaseAbort.abort();
      options.onSourceGone?.();
    }
    throw new Error("control-source-dir-gone");
  };
  const seal = async (): Promise<void> => {
    await assertSourceOurs();
    await sealAcceptedWorker(sourceDir, executionId, nonce);
    sealed = true;
  };
  try {
    await assertSourceOurs();
    const envelope = parseControlRequest("accept", await readJson(sourceDir, "envelope.json")) as StartEnvelopeV3;
    // Agent selection (2026-09-26), spec §4.6: accept sealed the materialized agent config; re-check it with the
    // rules that admitted it (agent-config-invalid, controller ruling W1-19) before any phase runs.
    // Task 5 review fix M-a: bytes that are not JSON are the same named failure as a config that fails its schema.
    const config = parseMaterializedAgentConfig(await readJson(sourceDir, "config.json").catch((error: unknown) => {
      if (error instanceof Error && error.message === "control-config-invalid") {
        throw new AgentError("agent-config-invalid", "config.json is not JSON");
      }
      throw error;
    }));
    if(envelope.mode==="verify-saved-result"&&agentConfigHash(config)!==envelope.claim.configHash)throw new Error("saved-result-config-mismatch");
    await assertSourceOurs();
    await initializeProcessRegistry(sourceDir);
    let cumulativeTokens = 0;
    let usageKnown = true;
    const byModelAccumulator = createByModelAccumulator();
    let observedRequest: HandoffRequestV1 | null = null;
    let deadlineInterrupted = false;
    let requestFrozen = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const armRequest = (request: NonNullable<typeof observedRequest>): void => {
      if (requestFrozen) return;
      observedRequest = request;
      stopRequested.requested = true;
      // Orca single-call estimate (2026-09-27), spec §5.3: a single call has no phase boundary to stop at, and its run is
      // settled as interrupted whatever the call returns (spec §6.5), so the request stops it now, not at its deadline.
      if (!isLoopEnvelope(envelope)) { phaseAbort.abort(); return; }
      if (deadlineTimer !== undefined || phaseAbort.signal.aborted) return;
      const delay = new Date(request.deadlineAt).getTime() - Date.now();
      if (delay <= 0) {
        deadlineInterrupted = true;
        phaseAbort.abort();
        return;
      }
      deadlineTimer = setTimeout(() => {
        deadlineInterrupted = true;
        phaseAbort.abort();
      }, delay);
      deadlineTimer.unref();
    };
    const initialRequest = await readHandoffRequestOptional(sourceDir);
    if (initialRequest !== null) armRequest(initialRequest);
    const observerStop = new AbortController();
    let readHandoff = true;
    let pendingHandoff: Promise<void> | undefined;
    let watcherError: unknown = null;
    const watcherFailed = (error: unknown): void => {
      watcherError ??= error;
      readHandoff = false;
      stopRequested.requested = true;
      phaseAbort.abort();
    };
    // Handoff monitoring can finish before ownership does. Only the handoff-file read becomes unnecessary.
    const watcher = (async () => {
      while (!observerStop.signal.aborted) {
        await assertSourceOurs();
        if (observerStop.signal.aborted) break;
        if (readHandoff && observedRequest === null) {
          pendingHandoff = readHandoffRequestOptional(sourceDir).then((next) => {
            if (next !== null && observedRequest === null) armRequest(next);
          }, watcherFailed);
          await pendingHandoff;
          pendingHandoff = undefined;
        }
        await sleep(STEADY_POLL_MS, undefined, { signal: observerStop.signal }).catch((error: unknown) => {
          if (!observerStop.signal.aborted) throw error;
        });
      }
    })().catch(watcherFailed);
    stopWatcher = async () => {
      readHandoff = false;
      observerStop.abort();
      await watcher;
      clearTimeout(deadlineTimer);
    };
    const settleRequest = async (): Promise<HandoffRequestV1 | null> => {
      readHandoff = false;
      clearTimeout(deadlineTimer);
      await pendingHandoff;
      // A registration that outlived its phase may still refuse prompt delivery, but cannot change this outcome.
      requestFrozen = true;
      clearTimeout(deadlineTimer);
      await liveCeilingWatch?.stop();
      await assertSourceOurs();
      if (watcherError !== null) throw watcherError;
      const request = observedRequest ?? await readHandoffRequestOptional(sourceDir);
      await assertSourceOurs();
      return request;
    };
    const onProcessRegistered = async (registration: { pid: number; pgid: number; startedAt: string; phase: string }): Promise<void> => {
      await assertSourceOurs();
      await registerProcess(sourceDir, registration);
      const request = await readHandoffRequestOptional(sourceDir);
      await assertSourceOurs();
      if (request !== null) {
        armRequest(request);
        // A check sends no prompt: it goes on, and the run stops after verify or at the request's deadline. Refusing it would
        // throw away the checks that already finished.
        if (registration.phase !== "verify-check") throw new Error("control-handoff-latched-before-prompt");
      }
    };
    if (!isLoopEnvelope(envelope)) {
      // Orca single-call estimate (2026-09-27), spec §5.2: one read-only structured call, forked before anything touches
      // git -- no attempt ref namespace, no worktree, no result repository.
      await runSingleCall(envelope, sourceDir, config, {
        executionId,
        signal: phaseAbort.signal,
        onProcessRegistered,
        assertSourceOurs,
        settleRequest,
        seal,
      });
      return;
    }
    const runDir = join(sourceDir, "run");
    registerAttemptRefNamespace(runDir, envelope.claim.runId);
    const allowanceContinuation = await readAllowanceContinuation(envelope);
    const contract = envelope.inputCheckpoint === null || allowanceContinuation !== undefined
      ? envelope.work.contract
      : await prepareContinuationContract(envelope.work.contract, runDir, envelope.inputCheckpoint);
    // Per-contract tool rules (spec 2026-10-22 §5): the report, computed by code once per (re)start of the worker before the
    // first phase -- also for a saved-result verify -- and replaced atomically, so a crash resume rewrites the true one.
    const toolRules = contract.executionPolicy.toolRules;
    if (toolRules !== undefined) {
      const kind = config.kind as "claude" | "codex" | "omp";
      const codexPath = kind === "codex" && toolRules.network && config.installation.sandbox === "workspace-write" ? codexConfigTomlPath(config.installation, undefined, process.env) : null;
      await writeToolRulesReport(runDir, buildToolRulesReport({ rules: toolRules, kind, installation: config.installation,
        codexNetwork: codexPath === null ? null : await readCodexNetworkAccess(codexPath), env: process.env, savedResult: envelope.mode === "verify-saved-result",
        ...(envelope.work.kind === "loop" && envelope.work.skillPluginDir !== undefined ? { skillPluginDir: envelope.work.skillPluginDir } : {}) }));
    }
    if (envelope.liveCeiling !== undefined) {
      await assertSourceOurs();
      liveCeilingWatch = await startLiveCeilingWatch(sourceDir, runDir, envelope.liveCeiling, assertSourceOurs);
    }
    // The run's work tokens recorded by earlier invocations (0 for a fresh run), so a resumed worker compares the whole run.
    const liveCeilingBaseTokens = liveCeilingWatch === undefined ? 0
      : (await readUsageEvents(sourceDir)).filter((event) => event.bucket === "work").at(-1)?.cumulative?.tokens ?? 0;
    const adapterOptions = envelope.work.kind === "loop" && envelope.work.skillPluginDir !== undefined
      ? { skillPluginDir: envelope.work.skillPluginDir }
      : envelope.work.codexSkillsDir !== undefined ? { codexSkillsDir: envelope.work.codexSkillsDir }
        : envelope.work.ompSkillsDir !== undefined ? { ompSkillsDir: envelope.work.ompSkillsDir } : undefined;
    await runLoop(contract, runDir, () => getDescriptor(config.kind).createAdapter(config, adapterOptions), {
      ...(envelope.protocol === 4 ? { workGrant: envelope.claim.grant.work, tokenPolicy: envelope.tokenPolicy } : {}),
      ...(liveCeilingWatch === undefined ? {} : { liveCeiling: { current: liveCeilingWatch.current, baseTokens: liveCeilingBaseTokens } }),
      // Live notes (Orca follow-up G Part 5): a saved-result recovery builds no prompt, so it takes none.
      ...liveNotesFor(envelope),
      allowanceContinuation,
      firstWorkspaceInput: envelope.inputCheckpoint ?? undefined,
      taskResultInput: envelope,
      executionFormatCapture: executionFormatCaptureFor(config),
      exhaustedCompletionCapture: config.kind === "codex" || config.kind === "omp" ? { config } : undefined,
      ompWithoutFinalCapture: config.kind === "omp" ? {config} : undefined,
      // Multi-repo runs (review M8): the envelope's base for each extra repository.
      ...(envelope.work.additionalRepos === undefined ? {} : { extraRepoBases: Object.fromEntries(envelope.work.additionalRepos.map((repo) => [repo.key, repo.base])) }),
      stopRequested,
      phaseSignal: phaseAbort.signal,
      onProcessRegistered,
      onRecoveryAttemptEntered: async ({attempt}) => {
        await assertSourceOurs();
        // A count-only, pre-provider fact. Verification usage remains a separate measured observation.
        await appendUsageObservation(sourceDir,{runId:envelope.claim.runId,generation:envelope.claim.generation,bucket:"work",observationId:`saved-result-attempt-${attempt}`,
          threadTotalTokens:0,elapsedMs:0,attempts:attempt,sessions:1,evidence:{kind:"saved-result-attempt-entry-v1",runId:envelope.claim.runId,generation:envelope.claim.generation,attempt,providerEntered:false}});
      },
      onSetupEnded: async ({ attempt, elapsedMs, outcome }) => {
        await assertSourceOurs();
        // Task setup commands (spec 2026-11-04 §4.4; fix round 2 ruling): every setup that ran is observed -- zero tokens
        // (setup makes no provider call) and its measured time -- also when it ends the attempt before any phase settles,
        // so a setup failure or a handoff during setup never leaves the run's work usage unknown. The thread
        // total is the running one (earlier attempts' usage stays as reported), under the same unknown-usage rule as a
        // settled phase.
        await appendUsageObservation(sourceDir, { runId: envelope.claim.runId, generation: envelope.claim.generation, bucket: "work", observationId: `attempt-${attempt}-setup`,
          threadTotalTokens: envelope.protocol === 4 && !usageKnown ? null : cumulativeTokens, elapsedMs, attempts: attempt, sessions: 1,
          evidence: { kind: "setup-ended-attempt-v1", runId: envelope.claim.runId, generation: envelope.claim.generation, attempt, outcome },
          phase: "setup" });
      },
      onPhaseSettled: async (observation) => {
        await assertSourceOurs();
        if (observation.completedWithResult && observation.withoutAgent !== true) {
          await recordCompletedPhase(sourceDir);
          await assertSourceOurs();
        }
        if (observation.tokenUsage === null) usageKnown = false;
        let byModel: ModelUsageV1[] | undefined;
        if (observation.tokenUsage !== null) {
          const next = cumulativeTokens + observation.tokenUsage;
          if (!Number.isSafeInteger(next)) throw new Error("control-usage-overflow");
          cumulativeTokens = next;
          byModel = byModelAccumulator.settle(observation.tokenUsage, observation.modelUsage, cumulativeTokens);
        }
        await appendUsageObservation(sourceDir, {
          runId: envelope.claim.runId,
          generation: envelope.claim.generation,
          bucket: "work",
          observationId: `attempt-${observation.attempt}-${observation.phase}`,
          threadTotalTokens: observation.tokenUsage === null || (envelope.protocol === 4 && !usageKnown) ? null : cumulativeTokens,
          elapsedMs: observation.elapsedMs,
          attempts: observation.attempt,
          sessions: 1,
          evidence: observation,
          ...(byModel === undefined ? {} : { byModel }),
          // Orca raw usage detail §8.1: the phase this event settles.
          phase: observation.phase,
        });
        const request = await readHandoffRequestOptional(sourceDir);
        if (request !== null) armRequest(request);
      },
      onRunSettledBeforeLeaseRelease: async (runState) => {
        const request = await settleRequest();
        if (request === null && !isTerminalRunStatus(runState.status)) {
          throw new Error("control-handoff-request-required");
        }
        const existingEvents = await readUsageEvents(sourceDir);
        const predictedHighWater = (existingEvents.at(-1)?.eventSeq ?? 0) + 1;
        const captureAllowance = envelope.protocol === 4 && (runState.waitingCause === "token-allowance" || isCeilingContinuation(runState));
        if (captureAllowance) await assertSourceOurs();
        const allowanceUsage = captureAllowance
          ? await captureKnownWorkUsageLedger(sourceDir, { runId: envelope.claim.runId, generation: envelope.claim.generation, usageHighWater: predictedHighWater })
          : undefined;
        if(envelope.mode==="verify-saved-result"&&runState.status==="succeeded"){
          try{
            const saved=await loadSavedResultRecovery(envelope);
            await assertSavedResultCompletionCandidate(runDir,saved,runState);
            await assertSourceOurs();
            const repository=await materializeResultRepository(envelope,runDir,runState.currentAttempt);
            await assertSavedResultDelivery(runDir,saved,runState,repository);
          }catch(error){
            Object.assign(runState,{status:"failed",waitingOnHuman:false,stopReason:error instanceof Error&&["saved-result-publication-unavailable","saved-result-source-stale"].includes(error.message)?error.message:"saved-result-modified-during-verification",lastTransitionAt:new Date().toISOString()});
            await assertSourceOurs();
            await createOwnedRunStateWriter()(runDir,runState);
          }
        }else if(envelope.work.attemptDelivery==="ref-v1"){
          // Change-sized runs (Orca spec 2026-11-19 §5.2.2-3): the attempt's end is recorded as a commit, under the lease, and
          // no result repository is made.
          await assertSourceOurs();
          await recordAttemptEnd(envelope, runDir, runState.currentAttempt);
        }else{
          await assertSourceOurs();
          await materializeResultRepository(envelope, runDir, runState.currentAttempt);
          // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.6): <sourceDir>/repos/<key> beside <sourceDir>/repo.
          await assertSourceOurs();
          await materializeExtraResultRepositories(envelope, runDir, runState.currentAttempt);
        }
        await assertSourceOurs();
        let result = (deadlineInterrupted || envelope.mode==="verify-saved-result"&&!isTerminalRunStatus(runState.status))
          ? "partial" as const
          : request !== null && !isTerminalRunStatus(runState.status)
            ? "complete" as const
            : runState.status === "succeeded"
              ? "complete" as const
              : runState.status === "blocked_waiting_human" || runState.status === "exhausted" || runState.status === "cancelled"
                ? "partial" as const
                : "failed" as const;
        let built = await buildHandoffPacket(envelope, request, runState, predictedHighWater, result, allowanceUsage);
        await assertSourceOurs();
        const handoffUsage = await appendUsageObservation(sourceDir, {
          runId: envelope.claim.runId,
          generation: envelope.claim.generation,
          bucket: "handoff",
          observationId: request === null ? `natural-${executionId}` : `handoff-${request.requestId}`,
          threadTotalTokens: 0,
          elapsedMs: 0,
          attempts: 0,
          sessions: 0,
          evidence: { requestId: request?.requestId ?? null, result, mechanical: true },
        });
        if(envelope.mode==="verify-saved-result"&&runState.status==="succeeded"){
          try{
            const saved=await loadSavedResultRecovery(envelope);
            await assertSavedResultDelivery(runDir,saved,runState,join(sourceDir,"repo"));
          }catch(error){
            Object.assign(runState,{status:"failed",waitingOnHuman:false,stopReason:error instanceof Error&&["saved-result-publication-unavailable","saved-result-source-stale"].includes(error.message)?error.message:"saved-result-modified-during-verification",lastTransitionAt:new Date().toISOString()});
            await assertSourceOurs();
            await createOwnedRunStateWriter()(runDir,runState);
            await assertSourceOurs();
            result="failed";built=await buildHandoffPacket(envelope,request,runState,handoffUsage.eventSeq,result,allowanceUsage);
          }
        }
        await assertSourceOurs();
        await persistHandoffCandidate(envelope, request, runState, built, {
          result,
          usageHighWater: handoffUsage.eventSeq,
        });
        if(runState.status==="failed"&&envelope.work.kind==="loop"){
          await assertSourceOurs();
          await finalizeOmpWithoutFinal(runDir,handoffUsage.eventSeq,async()=>undefined);
        }
        if(runState.status==="exhausted"&&envelope.work.kind==="loop"){
          await assertSourceOurs();
          try{await finalizeExhaustedCandidate(join(sourceDir,"run"),handoffUsage.eventSeq);}
          catch(error){await assertSourceOurs();await appendEvent(runDir,{type:"execution_complete_capture_failed",at:new Date().toISOString(),detail:`final usage: ${String(error)}`}).catch(()=>undefined);}
        }
        await seal();
      },
    });
  } catch (error) {
    await assertSourceOurs().then(() => recordWorkerError(sourceDir, error)).catch(() => undefined);
    if (sourceGone) throw new Error("control-source-dir-gone");
    throw error;
  } finally {
    try {
      await liveCeilingWatch?.stop();
      if (!sealed && !sourceGone) await seal();
    } finally {
      await stopWatcher();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runControlWorker(process.argv.slice(2), {
    onSourceGone: () => {
      process.exitCode = 1;
      setTimeout(() => process.exit(1), SOURCE_GONE_EXIT_GRACE_MS).unref();
    },
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
