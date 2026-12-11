import { createHash } from "node:crypto";
import { join } from "node:path";
import { getDescriptor } from "../agents/registry.js";
import type { MaterializedAgentConfigV1 } from "../agents/types.js";
import { attachedSingleCallCause, type SingleCallCauseV1 } from "../runtime/failureCause.js";
import { observedTokensOf, SingleCallOutputInvalid, type AttemptContext, type OwnerRecord } from "../runtime/types.js";
import { writeEvidence } from "./evidence.js";
import { candidatePath, identity, type CandidateV1 } from "./handoff.js";
import { atomicReplacePrivateFile, ensurePrivateDirectory } from "./paths.js";
import { canonicalHash, canonicalJson, type ArtifactRefV1, type HandoffRequestV1, type SingleCallStartEnvelope } from "./protocol.js";
import { recordCompletedPhase } from "./stopProof.js";
import { testCrashPoint } from "./testCrashPoint.js";
import { appendUsageObservation, reconciledByModel, type ModelUsageV1 } from "./usage.js";

// Orca single-call estimate (2026-09-27), spec docs/superpowers/specs/2026-09-27-single-call-estimate-design.md §5.2 in
// the Orca repository: single-call work is one read-only structured call. It never touches git (no attempt ref, no
// worktree, no result repository); it leaves exactly the files the control lifecycle reads -- processes, the completed
// count, usage, evidence, a released owner record and a candidate -- so accept, inspect, collect, handoff and the stop
// proof treat it like any run.

export const SINGLE_CALL_RECORD_SCHEMA = "ccloop-single-call-record-v1";

export interface SingleCallRecordV1 {
  schema: typeof SINGLE_CALL_RECORD_SCHEMA;
  /** sha256 of the prompt's UTF-8 bytes, so the caller can prove the call ran on the bytes it sent (spec §6.3). */
  promptSha256: string;
  /** sha256 of JSON.stringify(responseSchema) -- the exact string the runner passes to `--json-schema` (controller ruling F10). */
  responseSchemaSha256: string;
  outcome: "complete" | "aborted" | "failed";
  outputRef: ArtifactRefV1 | null;
  errorCode: string | null;
  /**
   * Tester #62 (Orca spec 2026-10-27-single-call-unknown-usage-settlement §4 C2, R5): the tokens the agent was seen spending
   * before a call that did not complete, when positive. Diagnostic only -- never booked, never `observedTokens`. Absent
   * otherwise, so every record without one is byte-identical to before.
   *
   * *** ERRATUM (Orca spec 2026-11-06-soft-mode-loop-run-settlement-design.md §3.2, §6, and its parent 2026-11-03-soft-mode-approximate-usage-design.md §2; Orca session 86352010) -- "never booked" no longer holds in an unlimited group: Orca books this floor (0 when there is none) as the call's approximate work usage. It is still a floor, never an exact figure or `observedTokens`; a finite group still never books it. ***
   */
  usageLowerBound?: { tokens: number };
  /**
   * Orca spec 2026-11-06 quota probe §4 step 2: the cause the adapter classified for a call that failed (codex, claude;
   * attachedSingleCallCause). Absent otherwise -- a complete, aborted or output-invalid call, or an adapter that names
   * none -- so every such record is byte-identical to before.
   */
  failureCause?: SingleCallCauseV1;
}

export interface SingleCallHooks {
  executionId: string;
  /** Aborted by a handoff request (spec §5.3) or a watcher failure. */
  signal: AbortSignal;
  onProcessRegistered: NonNullable<AttemptContext["onProcessRegistered"]>;
  /** Stops the worker's handoff watcher and answers the request it saw, or one on disk, or null. */
  settleRequest(): Promise<HandoffRequestV1 | null>;
  assertSourceOurs(): Promise<void>;
  seal(): Promise<void>;
}

/**
 * Final review (2026-09-28): the call's time limit sits this far under the grant's activeMs, so the elapsed time the
 * worker reports -- the call plus its kill grace, evidence and settle -- never exceeds what the grant allowed.
 */
export const SINGLE_CALL_ACTIVE_MARGIN_MS = 10_000;

const RESULT = { complete: "complete", aborted: "partial", failed: "failed" } as const;

/** A failure's own code when it has one, else the name its message starts with (claude-timeout, claude-exit-error, ...). */
function errorCodeOf(error: unknown): string {
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string") return code;
  return (error instanceof Error ? error.message : String(error)).split(":")[0]!;
}

/** The lower bound an adapter attached to a failure (omp: ompAdapter.ts singleCall), when a positive safe integer. */
function usageLowerBoundOf(error: unknown): number | null {
  const tokens = error !== null && typeof error === "object" ? (error as { usageLowerBound?: unknown }).usageLowerBound : undefined;
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

export async function runSingleCall(
  envelope: SingleCallStartEnvelope,
  sourceDir: string,
  config: MaterializedAgentConfigV1,
  hooks: SingleCallHooks,
): Promise<void> {
  const adapter = getDescriptor(config.kind).createAdapter(config);
  if (adapter.singleCall === undefined) throw new Error("single-call-unsupported");
  const { claim, work } = envelope;
  const runDir = join(sourceDir, "run");
  // Spec §5.2 item 1: an empty private directory is all the agent is given to stand in.
  const cwd = join(runDir, "cwd");
  await hooks.assertSourceOurs();
  await ensurePrivateDirectory(sourceDir, cwd);

  const startedAt = Date.now();
  let outcome: SingleCallRecordV1["outcome"];
  let output: unknown = null;
  let tokens: number | null = null;
  let modelUsage: ModelUsageV1[] | undefined;
  let usageEvidence: unknown = null;
  let errorCode: string | null = null;
  let usageLowerBound: number | null = null;
  let failureCause: SingleCallCauseV1 | null = null;
  let completedWithResult = false;
  try {
    const result = await adapter.singleCall({
      prompt: work.prompt,
      responseSchema: work.responseSchema,
      maxOutputTokens: work.maxOutputTokens,
      cwd,
      runDir,
      timeoutMs: Math.max(1, claim.grant.work.activeMs - SINGLE_CALL_ACTIVE_MARGIN_MS),
      signal: hooks.signal,
      onProcessRegistered: hooks.onProcessRegistered,
    });
    outcome = "complete";
    output = result.output;
    tokens = result.tokenUsage;
    modelUsage = result.modelUsage;
    usageEvidence = result.usageEvidence;
    completedWithResult = true;
  } catch (error) {
    // Checked before the signal (final review, 2026-09-28): a call that ran to its end and raced a handoff request keeps
    // its measured usage and its code rather than being read as stopped.
    if (error instanceof SingleCallOutputInvalid) {
      // Spec §5.2 item 8: the call ran to its end; its usage is booked, its answer is not an output.
      outcome = "failed";
      tokens = error.tokenUsage;
      usageEvidence = error.usageEvidence;
      errorCode = error.code;
      completedWithResult = true;
    } else if (hooks.signal.aborted) {
      // Spec §5.2 item 4: what the agent was observed spending before the stop, or null -- never 0.
      // *** ERRATUM (crash resume, 2026-10-02, Orca session ece96b67; ccloop spec 2026-10-02-crash-resume-and-orphan-reaping-design.md
      // §3.2) -- "never 0" no longer holds for one case: an aborted single call whose error carries neverStarted books 0
      // (observedTokensOf answers 0 for it). Every other aborted call is unchanged: observed tokens, or null. ***
      outcome = "aborted";
      tokens = observedTokensOf(error);
      usageLowerBound = usageLowerBoundOf(error);
    } else {
      // A timeout or a failed call still books what the agent was observed spending before it ended, or null.
      outcome = "failed";
      tokens = observedTokensOf(error);
      errorCode = errorCodeOf(error);
      usageLowerBound = usageLowerBoundOf(error);
      failureCause = attachedSingleCallCause(error);
    }
  }
  const elapsedMs = Date.now() - startedAt;

  await hooks.assertSourceOurs();
  if (completedWithResult) await recordCompletedPhase(sourceDir);
  await hooks.assertSourceOurs();
  const outputRef = outcome === "complete" ? await writeEvidence(sourceDir, Buffer.from(canonicalJson(output))) : null;
  // Orca accounts plan B2 (2026-10-07): the call's per-model breakdown, only when it adds up to the tokens booked.
  const byModel = reconciledByModel(modelUsage, tokens);
  await hooks.assertSourceOurs();
  await appendUsageObservation(sourceDir, {
    runId: claim.runId,
    generation: claim.generation,
    bucket: "work",
    observationId: "single-call",
    threadTotalTokens: tokens,
    elapsedMs,
    attempts: 1,
    sessions: 1,
    evidence: { phase: "single-call", outcome, errorCode, elapsedMs, tokenUsage: tokens, usageEvidence },
    ...(byModel === undefined ? {} : { byModel }),
  });

  const request = await hooks.settleRequest();
  const result = RESULT[outcome];
  // As the loop worker does: a mechanical handoff costs nothing, and Orca settles a run only once both buckets are
  // observed (Orca budget.ts hasObservedUsage).
  await hooks.assertSourceOurs();
  const handoffUsage = await appendUsageObservation(sourceDir, {
    runId: claim.runId,
    generation: claim.generation,
    bucket: "handoff",
    observationId: request === null ? `natural-${hooks.executionId}` : `handoff-${request.requestId}`,
    threadTotalTokens: 0,
    elapsedMs: 0,
    attempts: 0,
    sessions: 0,
    evidence: { requestId: request?.requestId ?? null, result, mechanical: true },
  });

  const record: SingleCallRecordV1 = {
    schema: SINGLE_CALL_RECORD_SCHEMA,
    promptSha256: createHash("sha256").update(work.prompt, "utf8").digest("hex"),
    // Controller ruling F10 (2026-09-28): the hash of the exact string handed to `--json-schema` (the runner stringifies
    // the schema as parsed from envelope.json, which accept wrote through canonicalJson), not of the caller's bytes --
    // ccloop and Orca sort keys differently, so this is evidence only; Orca compares promptSha256.
    responseSchemaSha256: createHash("sha256").update(JSON.stringify(work.responseSchema), "utf8").digest("hex"),
    outcome,
    outputRef,
    errorCode,
    ...(usageLowerBound === null ? {} : { usageLowerBound: { tokens: usageLowerBound } }),
    ...(failureCause === null ? {} : { failureCause }),
  };
  await hooks.assertSourceOurs();
  const handoff = await writeEvidence(sourceDir, Buffer.from(canonicalJson(record)));

  // Spec §5.2 item 7: no lease was ever held, so the owner record is written released; with the sealed worker and the
  // quiet registered group, proveStopped's conditions all hold.
  const now = new Date().toISOString();
  const owner: OwnerRecord = {
    runId: claim.runId,
    logicalSessionId: `${claim.runId}:single-call`,
    currentOwnerEpoch: 1,
    currentProcessInstanceId: hooks.executionId,
    lastAffirmedAt: now,
    ownerStatus: "current",
    supersededByEpoch: null,
    leaseAffirmedAt: null,
  };
  await hooks.assertSourceOurs();
  await atomicReplacePrivateFile(sourceDir, join(runDir, "owner-record.json"), Buffer.from(`${JSON.stringify(owner, null, 2)}\n`));

  const candidate: CandidateV1 = {
    ...identity(envelope),
    checkpointId: `checkpoint-${canonicalHash({ handoff, usageHighWater: handoffUsage.eventSeq }).slice(0, 48)}`,
    usageHighWater: handoffUsage.eventSeq,
    result,
    artifacts: outputRef === null ? [] : [outputRef],
    snapshot: null,
    missing: [],
    unresolvedRequestIds: [],
    stopProof: null,
    terminalOutcome: `single-call-${outcome}`,
    handoff,
  };
  await hooks.assertSourceOurs();
  await atomicReplacePrivateFile(sourceDir, candidatePath(sourceDir), Buffer.from(`${canonicalJson(candidate)}\n`));
  await testCrashPoint("candidate-fsynced");
  await hooks.seal();
}
