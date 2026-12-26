import { z } from "zod";
import type { ModelUsageV1 } from "../../control/usage.js";
import { EXECUTION_NORMALIZER_VERSION, executeAnswerForm, executionShapeIssues, normalizeExecutionFinal, type ExecutionDecoder } from "../executionNormalizer.js";
import type { UsageEvidence } from "../types.js";
import { phaseFinalAccepts, scanFinalMessage, verificationSchema, type PhaseResults } from "../codex/protocol.js";
import { ompPhaseTools, type OmpPhase } from "./phasePrompt.js";
import { causeDetail } from "../failureCause.js";
import { foldText, type JsonLine } from "../streamLines.js";

const planSchema = z.object({ summary: z.string(), primaryTargetPaths: z.array(z.string()) }).strict();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const safe = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Orca tester issues 125 and 158 (session 3cfc2e73): what the strict execute shape refused in a final that is one JSON
 * object, for diagnosis only -- the normalizer alone decides acceptance, and nothing classifies by this text. The issues
 * are those of the shape the answer aimed at (partial when it names completionStatus), parsed alone: zod's union would
 * report whichever branch failed only on unrecognized keys. At most 8.
 */
export type ExecutionFormatIssue = { path: string; message: string };
export function executionFormatIssues(final: string): ExecutionFormatIssue[] {
  // Orca tester issue #274: the shape choice moved to executionShapeIssues, shared with the codex and claude decoders.
  return executionShapeIssues(final).slice(0, 8).map((issue) => ({ path: issue.path.join("."), message: issue.message }));
}

// Mirrors omp's isActionableContent (messages.ts:544) for the stop branch: thinking is actionable only when signed.
const ALWAYS_ACTIONABLE_BLOCKS = new Set(["toolCall", "image", "redactedThinking", "anthropicServerTool"]);
export function actionableStop(message: Record<string, unknown>): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some((block) => {
    if (!record(block) || typeof block.type !== "string") return false;
    if (ALWAYS_ACTIONABLE_BLOCKS.has(block.type)) return true;
    if (block.type === "text") return typeof block.text === "string" && block.text.trim().length > 0;
    if (block.type === "thinking") return typeof block.thinkingSignature === "string" && block.thinkingSignature.trim().length > 0;
    return false;
  });
}

export function assistantUsage(message: Record<string, unknown>): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } {
  if (!record(message.usage)) throw new Error("omp-usage-invalid");
  const { input, output, cacheRead, cacheWrite, totalTokens } = message.usage;
  if (!safe(input) || !safe(output) || !safe(cacheRead) || !safe(cacheWrite) || !safe(totalTokens)
    || input + output + cacheRead + cacheWrite !== totalTokens) throw new Error("omp-usage-invalid");
  return { input, output, cacheRead, cacheWrite, total: totalTokens };
}

/** The diagnostic lower bound never becomes a ccloop usage observation. */
// *** ERRATUM (live token threshold, ccloop issue #225, 2026-11-10; spec 2026-11-10-live-token-threshold-design.md) -- one
// case books it: a phase runLoop stops because this sum passed the live token threshold books the sum it observed (the omp
// adapter's observedTokens, a lower bound) and writes no usage-lower-bound.json. Every other unfinished omp call is unchanged. ***
export function ompUsageLowerBound(events: string): number | null {
  return foldText(events, new OmpLowerBoundFold()).value();
}

/** Live transcript (Orca spec 2026-10-23 §10.2.3): ompUsageLowerBound as a fold. */
export class OmpLowerBoundFold {
  private total = 0;
  push(line: JsonLine): void {
    if (line.kind !== "row") return;
    const row = line.row;
    if (!record(row) || row.type !== "message_end" || !record(row.message) || row.message.role !== "assistant") return;
    try { this.total += assistantUsage(row.message).total; } catch { /* incomplete row */ }
  }
  value(): number | null { return Number.isSafeInteger(this.total) && this.total > 0 ? this.total : null; }
}

/**
 * The assistant messages' summed usage, read one message at a time. Any unreadable usage is omp-usage-invalid, as is a
 * total that is not a positive safe integer -- the checks decodeOmpPhase and decodeOmpSingleCall made over their message
 * lists, without keeping the list.
 */
export class OmpUsageSum {
  private invalid = false;
  private readonly sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  // Orca raw usage detail §3: each assistant message is one model request, with its own usage.
  private requests = 0;
  private maxRequestInput = 0;
  add(message: Record<string, unknown>): void {
    if (this.invalid) return;
    let usage: ReturnType<typeof assistantUsage>;
    try { usage = assistantUsage(message); } catch { this.invalid = true; return; }
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) this.sums[key] += usage[key];
    this.requests += 1;
    this.maxRequestInput = Math.max(this.maxRequestInput, usage.input + usage.cacheRead + usage.cacheWrite);
  }
  /** The one entry of the selected model: the four summed parts, the request count and the largest request's input. */
  modelUsage(model: string): ModelUsageV1[] {
    const { input, output, cacheRead, cacheWrite } = this.checked();
    return [{ model, input, output, cacheRead, cacheWrite, requests: this.requests, maxRequestInput: this.maxRequestInput }];
  }
  checked(): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } {
    if (this.invalid || !Object.values(this.sums).every(Number.isSafeInteger) || this.sums.total === 0) throw new Error("omp-usage-invalid");
    return { ...this.sums };
  }
}

export function decodeOmpPhase<P extends OmpPhase>(phase: P, events: string, expectedSelector: string): PhaseResults[P] {
  return foldText(events, new OmpPhaseFold(phase, expectedSelector)).value() as PhaseResults[P];
}

/**
 * Live transcript (Orca spec 2026-10-23 §10.2.3): decodeOmpPhase as a fold. The first failing line decides and later lines
 * are not read, as the loop's first throw did. Of the assistant messages it keeps only what the verdicts read: their summed
 * usage, whether any named another model, and the last one (the answer). A line too large to keep is
 * `omp-events-line-too-large`.
 */
export class OmpPhaseFold {
  private error: string | null = null;
  private forbiddenDetail: string | null = null;
  private readonly allowed: Set<string>;
  private readonly pendingTools = new Map<string, string>();
  private ended = false;
  private terminalCount = 0;
  private messages = 0;
  private readonly usage = new OmpUsageSum();
  private wrongModel = false;
  private last: Record<string, unknown> | undefined;

  constructor(private readonly phase: OmpPhase, private readonly expectedSelector: string, private readonly decoder: ExecutionDecoder = EXECUTION_NORMALIZER_VERSION) {
    this.allowed = new Set(ompPhaseTools(phase));
  }

  // Plan phase tools (spec 2026-10-27-plan-phase-tools): a tool the phase does not have is named, so the adapter can classify
  // the refusal; a protocol anomaly in the same code family (orphan or duplicate id, pending tool) carries no detail.
  private forbidTool(name: string, path: unknown): void {
    this.error = "omp-phase-tool-forbidden";
    const on = typeof path === "string" && path.trim() !== "" ? ` on ${path.trim()}` : "";
    this.forbiddenDetail = causeDetail(`${this.phase} phase allows ${ompPhaseTools(this.phase).join(", ")}; the agent called ${name}${on}`);
  }

  push(line: JsonLine): void {
    if (this.error !== null || line.kind === "blank") return;
    if (line.kind === "too-large") { this.error = "omp-events-line-too-large"; return; }
    if (line.kind === "unparsed") { this.error = "omp-events-invalid"; return; }
    const raw = line.row;
    if (!record(raw) || typeof raw.type !== "string") { this.error = "omp-events-invalid"; return; }
    if (this.ended && raw.type === "tool_execution_start") { this.error = "omp-phase-tool-forbidden"; return; }
    if (this.ended && raw.type !== "turn_end" && raw.type !== "agent_end") { this.error = "omp-phase-continuation"; return; }
    if (raw.type === "extension_ui_request" || raw.type.includes("subagent")) { this.forbidTool(raw.type, undefined); return; }
    if (raw.type === "tool_execution_start") {
      if (typeof raw.toolCallId !== "string" || typeof raw.toolName !== "string" || this.pendingTools.has(raw.toolCallId)) { this.error = "omp-phase-tool-forbidden"; return; }
      if (!this.allowed.has(raw.toolName)) { this.forbidTool(raw.toolName, record(raw.args) ? raw.args.path : undefined); return; }
      this.pendingTools.set(raw.toolCallId, raw.toolName);
    }
    if (raw.type === "tool_execution_end") {
      if (typeof raw.toolCallId !== "string" || typeof raw.toolName !== "string" || this.pendingTools.get(raw.toolCallId) !== raw.toolName) {
        this.error = "omp-phase-tool-forbidden"; return;
      }
      this.pendingTools.delete(raw.toolCallId);
    }
    if (raw.type === "message_end" && record(raw.message) && raw.message.role === "assistant") {
      this.messages += 1;
      this.last = raw.message;
      this.usage.add(raw.message);
      if (`${raw.message.provider}/${raw.message.model}` !== this.expectedSelector) this.wrongModel = true;
      // omp's isEmptyAssistantStop retries an empty stop (measured: thinking-only, unsigned), so it is not this phase's answer.
      if (raw.message.stopReason === "stop" && actionableStop(raw.message)) this.ended = true;
    }
    if (raw.type === "agent_end") {
      this.terminalCount += 1;
      if (raw.isTerminal === false || raw.willContinue === true || this.terminalCount > 1) { this.error = "omp-phase-continuation"; return; }
    }
  }

  value(): PhaseResults[OmpPhase] {
    const { phase, expectedSelector } = this;
    if (this.error !== null) {
      throw this.forbiddenDetail === null ? new Error(this.error) : Object.assign(new Error(this.error), { code: this.error, detail: this.forbiddenDetail });
    }
    if (this.pendingTools.size !== 0) throw new Error("omp-phase-tool-forbidden");
    if (this.terminalCount !== 1 || this.messages === 0) throw new Error("omp-no-completion");
    const totals = this.usage.checked();
    const usageEvidence: UsageEvidence = {
      usageStatus: "present",
      fields: {
        input_tokens: { status: "absent" }, output_tokens: { status: "absent" },
        inputTokens: { status: "finite", value: totals.input }, outputTokens: { status: "finite", value: totals.output },
      },
      cacheFields: {
        cache_creation_input_tokens: { status: "finite", value: totals.cacheWrite },
        cache_read_input_tokens: { status: "finite", value: totals.cacheRead },
      },
      selectedInputField: "inputTokens", selectedOutputField: "outputTokens", normalizedTotal: totals.total,
    };
    const modelUsage: ModelUsageV1[] = this.usage.modelUsage(expectedSelector);
    if (this.wrongModel) throw Object.assign(new Error("omp-model-mismatch"), { observedTokens: totals.total });
    const final = this.last!;
    if (!this.ended || final.stopReason !== "stop" || !Array.isArray(final.content)) throw Object.assign(new Error("omp-no-completion"), { observedTokens: totals.total });
    const text = final.content.filter((item): item is { type: "text"; text: string } => record(item) && item.type === "text" && typeof item.text === "string").map((item) => item.text).join("");
    // Orca tester #347: a refused execute final carries its form (executeAnswer); the adapter classifies it with the tools seen.
    if (!text.trim()) throw Object.assign(new Error("omp-result-invalid"), { observedTokens: totals.total }, phase === "execute" ? { executeAnswer: executeAnswerForm(text, null) } : {});
    let result: unknown;
    if (phase === "execute") {
      const normalized = normalizeExecutionFinal(text, this.decoder);
      if (normalized.status !== "available") {
        // Issues 125/158: the failure carries its normalization and a bounded detail; the error and its cause are unchanged.
        // *** ERRATUM (Orca tester #347, session 4389b15f, 2026-11-18): the error is unchanged; its cause is no longer --
        // `executeAnswer` below lets the adapter classify it (failure-causes spec, Correction 2026-11-18). ***
        const issues = executionFormatIssues(text), first = issues[0];
        const formatDetail = causeDetail(first === undefined ? `${normalized.reason}: the final message is not one JSON object` : `${normalized.reason}: ${first.path === "" ? "(top level)" : first.path}: ${first.message}`);
        throw Object.assign(new Error("omp-result-invalid"), { observedTokens: totals.total, formatDetail, formatNormalization: { reason: normalized.reason, diagnostic: normalized.diagnostic, issues },
          executeAnswer: executeAnswerForm(text, normalized.diagnostic) });
      }
      result = normalized.execution;
    } else {
      const { extraction } = scanFinalMessage(text, phaseFinalAccepts(phase));
      let raw: unknown;
      try { raw = extraction.method === "candidate" ? extraction.value : JSON.parse(text); }
      catch { throw Object.assign(new Error("omp-result-invalid"), { observedTokens: totals.total }); }
      const parsed = (phase === "plan" ? planSchema : verificationSchema).safeParse(raw);
      if (!parsed.success) throw Object.assign(new Error("omp-result-invalid"), { observedTokens: totals.total });
      result = parsed.data;
    }
    return { ...(result as object), tokenUsage: totals.total, usageEvidence, modelUsage } as PhaseResults[OmpPhase];
  }
}
