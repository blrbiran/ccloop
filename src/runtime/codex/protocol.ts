import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { boundedTaskResult } from "../taskResult.js";
import type { ModelUsageV1 } from "../../control/usage.js";
import type { AttemptPlan, ExecutionResult, UsageEvidence, VerificationResult } from "../types.js";
import { foldText, type JsonLine } from "../streamLines.js";

export type CodexPhase = "plan" | "execute" | "verify";
const configSchema = z.object({
  command: z.tuple([z.string().min(1).refine(isAbsolute)]).rest(z.string()),
  model: z.string().trim().min(1), budgetMode: z.literal("soft"),
  sandbox: z.enum(["read-only", "workspace-write"]),
  timeoutMs: z.number().int().positive().max(2_147_483_647),
  killGraceMs: z.number().int().nonnegative().max(60_000),
  // Activity watchdog (spec 2026-10-21 §2.1): the installation's idle limit; absent ⇒ min(10 min, timeoutMs), null ⇒ off.
  idleTimeoutMs: z.number().int().positive().max(2_147_483_647).nullable().optional(),
}).strict();
export type CodexConfig = z.infer<typeof configSchema>;
export function parseCodexConfig(raw: unknown): CodexConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`codex-config-invalid: ${parsed.error.message}`);
  return parsed.data;
}

const strings = z.array(z.string());
const plan = z.object({summary:z.string(), primaryTargetPaths:strings}).strict();
// Reported decisions and debug (spec 2026-10-20 §4.1): carried opaquely, like taskResult, and kept last, so an answer that
// reports neither (they are removed when null, src/runtime/reportedDecisions.ts) keeps today's key order and bytes.
const executionFields = {taskResult:z.unknown().optional(),changedFiles:strings, diffPatch:z.string(), commandOutputs:strings, stdoutStderrLog:z.string(),decisions:z.unknown().optional(),debug:z.unknown().optional(),flow:z.unknown().optional()};
const complete = z.object(executionFields).strict();
const partial = z.object({...executionFields,completionStatus:z.literal("partial"),failureType:z.enum(["timeout","error"]),failureMessage:z.string()}).strict();
/** The answer agents gave until 2026-12-26; read only to replay a saved result captured then (`strict-execution-v1`). */
export const executionSchema = z.union([complete,partial]);
const execution = executionSchema;
export const verificationSchema = z.object({approved:z.boolean(),rejectCategory:z.string(),primaryTargetPaths:strings,failingCommand:z.string().nullable(),safeToRetry:z.boolean(),evidence:strings,pauseSignals:strings,stopSignals:strings}).strict();
const verification = verificationSchema;
const schemas = {plan,execute:execution,verify:verification};
const string = {type:"string"};
const array = {type:"array",items:string};
const object = (properties: Record<string,unknown>) => ({type:"object",properties,required:Object.keys(properties),additionalProperties:false});
export function phaseJsonSchema(phase: CodexPhase): Record<string, unknown> {
  if (phase === "plan") return object({summary:string,primaryTargetPaths:array});
  if (phase === "verify") return object({approved:{type:"boolean"},rejectCategory:string,primaryTargetPaths:array,failingCommand:{type:["string","null"]},safeToRetry:{type:"boolean"},evidence:array,pauseSignals:array,stopSignals:array});
  const fields = {changedFiles:array,diffPatch:string,commandOutputs:array,stdoutStderrLog:string};
  const optionalReport = (fields: Record<string, unknown>) => ({...object(fields), properties:{...fields,taskResult:{}}});
  return {anyOf:[optionalReport(fields),optionalReport({...fields,completionStatus:{type:"string",enum:["partial"]},failureType:{type:"string",enum:["timeout","error"]},failureMessage:string})]};
}

/**
 * Reported decisions and debug (spec 2026-10-20 §4.1): the provider demands every property, so both are required and
 * nullable, through `anyOf` (not `type: [..,"null"]`), and every object node is strict. `null` reports nothing; the
 * shared unreported step removes it. Only the wire schema has them: phaseJsonSchema("execute") stays the legacy shape
 * saved-result recovery compares archives against.
 */
const nullable = (schema: Record<string, unknown>) => ({anyOf:[schema,{type:"null"}]});
const decisionItem = object({question:string,chose:string,alternatives:{type:"array",items:object({option:string,why_not:string})},because:string,scope:string,kind:string,importance:string});
const reported = {
  decisions:nullable({type:"array",items:decisionItem}),
  debug:nullable(object({choseInstead:nullable(string),reproTests:nullable(array),reproCommand:nullable(string),
    reproduction:nullable({type:"string",enum:["not-expressible"]}),reproductionReason:nullable(string),
    // debug.located (spec 2026-10-22-debug-located-design.md §4.1): where a coarse correction applies. Every member is
    // required, so an absent id is null; the shared unreported step removes those nulls.
    located:nullable(object({groupId:nullable(string),runId:nullable(string),decisionId:nullable(string),paths:array,because:string}))})),
  // flow (spec 2026-10-22-flow-answer-key-design.md §3): Orca's flow-step report, closed for the provider. `needs` is one flat
  // anyOf of Orca's two kinds and null; Orca's `candidates` is a record with template-named keys, which no strict schema can
  // express, so codex cannot report it (writer's call F1). The shared unreported step removes the nulls.
  flow:nullable(object({
    needs:{anyOf:[object({kind:{type:"string",enum:["confirmation"]},what:string,payloadSummary:string}),
      object({kind:{type:"string",enum:["input"]},question:string,candidates:array}),{type:"null"}]},
    effect:nullable(object({remoteId:string,url:nullable(string)}))})),
};
const report = object({schema:{type:"string",enum:["task-result-v1"]},goal:string,completedWork:array,conclusions:array,
  outputs:{type:"array",items:object({path:string,label:string})},limitations:array});
/**
 * Strict provider wire shape of the execute answer (spec 2026-12-26-observed-execution-design.md §2.1): every property is
 * required, so what may be left out is nullable.
 */
export function executeWireJsonSchema(): Record<string, unknown> {
  return object({commandOutputs:array,stdoutStderrLog:string,unfinished:nullable(string),taskResult:nullable(report),...reported});
}
/** The wire shape codex was given until 2026-12-26, frozen: saved-result recovery compares archives against it. */
export function archivedExecuteWireJsonSchema(): Record<string, unknown> {
  const business = phaseJsonSchema("execute") as {anyOf:Array<{properties:Record<string,unknown>}>};
  return {anyOf:business.anyOf.map((alternative) => {
    const {taskResult: _optional, ...fields} = alternative.properties;
    return {anyOf:[object({...fields,...reported}),object({...fields,taskResult:report,...reported})]};
  })};
}

const record = (x: unknown): x is Record<string,unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
// Orca tester #519: only codex's own retry prefix is read, never the reason after it, which codex words per cause
// (gateway 504, idle timeout, ...). The guard is the outcome: CodexUsageFold keeps such a row fatal unless a turn.completed
// follows it, and the adapter separately requires exit 0 and a valid final.
function reconnectDiagnostic(message: unknown): boolean {
  if (typeof message !== "string") return false;
  const match = /^Reconnecting\.\.\. (\d+)\/(\d+)(?!\d)/.exec(message);
  return match !== null && Number(match[1]) >= 1 && Number(match[1]) <= Number(match[2]);
}
export type PhaseResults = {plan:AttemptPlan; execute:ExecutionResult; verify:VerificationResult};
/**
 * Orca handoff delivery (2026-09-25), spec §13.1 C-3: the total of the last well-formed
 * `turn.completed` usage in the stdout a phase wrote before it stopped, or null when there is none.
 * Unlike decodeCodexResult this tolerates a torn last line and other rows: a stopped phase's stdout
 * ends wherever the kill landed.
 * Honest registration: real codex reports usage only at phase end, so a handoff deadline that aborts
 * mid-turn usually leaves no `turn.completed` line to read here — this function then answers null (not
 * an estimate) and that run's usage stays unknown, keeping it unrecoverable.
 *
 * *** ERRATUM (Orca backlog #15, human-authorized 2026-09-29, Orca session 2724716d) -- the sentence above that
 * "real codex reports usage only at phase end" is written as a fact, but it was never measured. The plan it came
 * from (Orca docs/superpowers/plans/2026-09-25-handoff-delivery.md, §0 item (10)) inferred it from reading this
 * source and marked it as a guess, because no events.jsonl from a real codex run was kept in either repository to
 * check it against; Orca's final review of that round names this comment (finding M4 in Orca
 * .superpowers/sdd/2026-09-25-handoff-delivery/final-review.md). Read that sentence as unmeasured. What this function
 * reads, and that it answers null rather than an estimate, is unchanged. ***
 */
export function observedTurnUsage(events: string): number | null {
  return foldText(events, new TurnUsageFold()).value();
}

/** Live transcript (Orca spec 2026-10-23 §10.2.3): observedTurnUsage as a fold over lines. */
export class TurnUsageFold {
  private observed: number | null = null;
  push(line: JsonLine): void {
    if (line.kind !== "row") return;
    const row = line.row;
    if (!record(row) || row.type !== "turn.completed" || !record(row.usage)) return;
    const input = row.usage.input_tokens, output = row.usage.output_tokens;
    if (!integer(input) || !integer(output) || !Number.isSafeInteger(input + output) || input + output === 0) return;
    this.observed = input + output;
  }
  value(): number | null { return this.observed; }
}

export function decodeCodexUsage(events:string, uniqueCompletion=false): {tokenUsage:number;usageEvidence:UsageEvidence} {
  return foldText(events, new CodexUsageFold(uniqueCompletion)).value();
}

/**
 * Live transcript (Orca spec 2026-10-23 §10.2.3): decodeCodexUsage as a fold. The first failing line decides, as the loop's
 * first throw did; later lines are not read. A line too large to keep is `codex-events-line-too-large` (spec §10.2.3), where
 * the whole stream used to be stopped at 16 MiB instead.
 */
export class CodexUsageFold {
  private error: string | null = null;
  private completed: Record<string, unknown> | undefined;
  private completedJson = "";
  private pendingReconnect = false;
  constructor(private readonly uniqueCompletion = false) {}
  push(line: JsonLine): void {
    if (this.error !== null || line.kind === "blank") return;
    if (line.kind === "too-large") { this.error = "codex-events-line-too-large"; return; }
    if (line.kind === "unparsed") { this.error = "codex-events-invalid"; return; }
    const row = line.row;
    if (!record(row) || typeof row.type !== "string") { this.error = "codex-events-invalid"; return; }
    if (row.type === "turn.failed") { this.error = "codex-event-error"; return; }
    if (row.type === "error") {
      if (this.completed === undefined && reconnectDiagnostic(row.message)) { this.pendingReconnect = true; return; }
      this.error = "codex-event-error"; return;
    }
    if (row.type !== "turn.completed") return;
    const json = JSON.stringify(row);
    if (this.completed && (this.uniqueCompletion || this.completedJson !== json)) { this.error = "codex-conflicting-completion"; return; }
    this.completed = row; this.completedJson = json; this.pendingReconnect = false;
  }
  value(): {tokenUsage:number;usageEvidence:UsageEvidence} {
    if (this.error !== null) throw new Error(this.error);
    if (this.pendingReconnect) throw new Error("codex-event-error");
    return codexUsageOf(this.completed);
  }
}

function codexUsageOf(completed: Record<string, unknown> | undefined): {tokenUsage:number;usageEvidence:UsageEvidence} {
  if (!completed) throw new Error("codex-no-completion");
  const usage = completed.usage;
  if (!record(usage)) throw new Error("codex-usage-invalid");
  const input = usage.input_tokens, output = usage.output_tokens;
  if (!integer(input) || !integer(output) || !Number.isSafeInteger(input + output)) throw new Error("codex-usage-invalid");
  for (const [field,limit] of [["cached_input_tokens",input],["reasoning_output_tokens",output]] as const) {
    const v = usage[field];
    if (v !== undefined && (!integer(v) || v > limit)) throw new Error("codex-usage-invalid");
  }
  const tokenUsage = input + output;
  if (tokenUsage === 0) throw new Error("codex-usage-unavailable");
  const usageEvidence: UsageEvidence = {
    usageStatus:"present", fields:{input_tokens:{status:"finite",value:input},output_tokens:{status:"finite",value:output},inputTokens:{status:"absent"},outputTokens:{status:"absent"}},
    selectedInputField:"input_tokens",selectedOutputField:"output_tokens",normalizedTotal:tokenUsage,
  };
  return {tokenUsage,usageEvidence};
}

export function decodeCodexResult<P extends CodexPhase>(phase:P, events:string, final:string): PhaseResults[P] {
  return codexResultOf(phase, decodeCodexUsage(events), final);
}

/** decodeCodexResult with the usage already decoded (by CodexUsageFold, lenient mode). */
export function codexResultOf<P extends CodexPhase>(phase:P, decodedUsage:{tokenUsage:number;usageEvidence:UsageEvidence}, final:string): PhaseResults[P] {
  const {tokenUsage,usageEvidence}=decodedUsage;
  let raw: unknown;
  try { raw = JSON.parse(final); } catch { throw new Error("codex-result-invalid"); }
  if (phase === "execute" && record(raw) && Object.hasOwn(raw, "taskResult")) raw.taskResult = boundedTaskResult(raw.taskResult);
  const parsed = schemas[phase].safeParse(raw);
  if (!parsed.success) throw new Error(`codex-result-invalid: ${parsed.error.message}`);
  // Validation above selects the phase schema; the generic preserves that selection for callers.
  return {...parsed.data, tokenUsage, usageEvidence} as PhaseResults[P];
}

/**
 * Orca accounts plan B3 (2026-10-07): the usage of the run's single model, re-read from the `turn.completed` row that
 * decodeCodexResult validated (call it on events that decoded). `input` is the non-cached input, so the entry adds up to
 * input_tokens + output_tokens, the tokenUsage decodeCodexResult reports. Null when there is no usable completion or the
 * model name is one the usage schema refuses (empty, over 200 chars): absent, never a guess.
 */
export function codexModelUsage(events: string, model: string): ModelUsageV1[] | null {
  return foldText(events, new ModelUsageFold()).value(model);
}

/** Live transcript (Orca spec 2026-10-23 §10.2.3): codexModelUsage as a fold; it keeps only the last completion's usage. */
export class ModelUsageFold {
  private usage: Record<string, unknown> | undefined;
  push(line: JsonLine): void {
    if (line.kind === "row" && record(line.row) && line.row.type === "turn.completed" && record(line.row.usage)) this.usage = line.row.usage;
  }
  value(model: string): ModelUsageV1[] | null { return modelUsageOf(this.usage, model); }
}

function modelUsageOf(usage: Record<string, unknown> | undefined, model: string): ModelUsageV1[] | null {
  if (model.length < 1 || model.length > 200) return null;
  if (!usage) return null;
  const { input_tokens: total, output_tokens: output, cached_input_tokens: cached = 0, reasoning_output_tokens: reasoning } = usage;
  if (!integer(total) || !integer(output) || !integer(cached) || cached > total) return null;
  // Orca raw usage detail §3: the turn's reasoning, a sub-part of output, when codex reported it; codex gives turn totals
  // only, so requests and maxRequestInput stay absent.
  const detail = integer(reasoning) && reasoning <= output ? { reasoning } : {};
  return [{ model, input: total - cached, output, cacheRead: cached, cacheWrite: 0, ...detail }];
}

/**
 * Codex phase output hardening (2026-10-08), spec §3.2: the phase's strict acceptance test for extractFinalObject. Plan
 * and verify use their phase schema; execute uses the strict {result} envelope whose result must pass the execution union.
 * Spec §7 (final-review fix): the acceptor carries the phase's discriminating keys, which make a node *answer-shaped*
 * (rule 1), and a verify acceptor takes only a rejection (rule 2), so extraction can never yield approval.
 */
const executeEnvelope = z.object({result:execution}).strict();
const phaseAnswerKeys: Record<CodexPhase, readonly string[]> = { plan: ["summary", "primaryTargetPaths"], execute: ["result"], verify: ["approved"] };
export type PhaseAcceptor = ((value: unknown) => boolean) & { readonly keys: readonly string[]; readonly opaqueTaskResult?: boolean };
export function phaseFinalAccepts(phase: CodexPhase): PhaseAcceptor {
  const schema: z.ZodTypeAny = phase === "execute" ? executeEnvelope : schemas[phase];
  const accepts = phase === "verify"
    ? (value: unknown) => schema.safeParse(value).success && (value as { approved: unknown }).approved === false
    : (value: unknown) => schema.safeParse(value).success;
  return Object.assign(accepts, { keys: phaseAnswerKeys[phase], ...(phase === "execute" ? { opaqueTaskResult: true } : {}) });
}

export type FinalExtraction =
  | { method: "whole"; value: unknown }
  | { method: "candidate"; value: unknown; candidates: number; valid: number }
  | { method: "none"; candidates: number; valid: number };
const MAX_NODES = 100_000, MAX_DEPTH = 1_000;
const OPAQUE_REPORT_KEYS: ReadonlySet<string> = new Set(["taskResult", "decisions", "debug", "flow"]);
/** Parsed, transport-bounded JSON only: canonical streaming identity without recursive stringify or candidate depth. */
function canonicalJsonHash(value: unknown, reports?: WeakMap<object, string>): string {
  const hash = createHash("sha256");
  const stack: Array<{ value: unknown } | { token: string }> = [{ value }];
  while (stack.length) {
    const work = stack.pop()!;
    if ("token" in work) { hash.update(work.token); continue; }
    const item = work.value;
    if (item === null || typeof item !== "object") { hash.update(JSON.stringify(item)); continue; }
    const array = Array.isArray(item), keys = array ? Object.keys(item) : Object.keys(item).sort();
    hash.update(array ? "[" : "{"); stack.push({ token: array ? "]" : "}" });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i], fingerprint = key === "taskResult" ? reports?.get(item) : undefined;
      // This internal non-JSON token cannot collide with a model-written JSON surrogate; it never enters returned data.
      stack.push(fingerprint === undefined ? { value: (item as Record<string, unknown>)[key] } : { token: "@task-result-sha256:" + fingerprint });
      if (!array) stack.push({ token: JSON.stringify(key) + ":" });
      if (i > 0) stack.push({ token: "," });
    }
  }
  return hash.digest("hex");
}
/**
 * Codex phase output hardening (2026-10-08), spec §3.2 as corrected by §7: find the phase answer in a final message a
 * provider let the model decorate. A final message that is whole JSON is returned as is (acceptance is then decided
 * exactly as before). Otherwise every top-level balanced {…} span is parsed (a fence needs no separate handling: the brace
 * pass scans its text) and every object node of every span is walked. A node carrying one of the phase's discriminating
 * keys is answer-shaped and counts whether or not it is valid: the answer is the one distinct answer-shaped node, and only
 * if the acceptor takes it. Two or more distinct answer-shaped nodes are `none`, so a schema-valid template can never
 * stand in for an off-schema real answer. Fail closed on hidden text: an unclosed `{`, a span that is not JSON, or a walk
 * past MAX_NODES object nodes or MAX_DEPTH levels could hide another answer, so the result is `none` and `hidden` is true.
 * `candidates` counts distinct parsed spans, `valid` the accepted ones among the distinct answer-shaped nodes seen (the
 * walk stops examining answer-shaped nodes at the second: the result is then `none` whatever follows).
 */
export function scanFinalMessage(final: string, accepts: PhaseAcceptor, strictExecution = false): { extraction: FinalExtraction; hidden: boolean } {
  if (!strictExecution) {
    try { return { extraction: { method: "whole", value: JSON.parse(final) }, hidden: false }; } catch { /* not whole JSON: look for candidates */ }
  }
  const spans: string[] = [];
  // Brace spans: string state only inside an object (depth >= 1), so a stray quote in prose cannot hide one; a `}` at
  // depth 0 is ignored; an unclosed `{` never closes (its text is hidden from the matcher, handled below).
  let depth = 0, spanStart = 0, inString = false, escaped = false;
  for (let i = 0; i < final.length; i++) {
    const c = final[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === "{") {
      if (depth === 0) spanStart = i;
      depth++;
    } else if (c === "}") {
      if (depth > 0 && --depth === 0) spans.push(final.slice(spanStart, i + 1));
    } else if (c === '"' && depth > 0) inString = true;
  }
  let hidden = depth > 0, nodes = 0, answer: unknown;
  const sortKeys = (_key: string, v: unknown) => record(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v;
  const seen = new Set<string>(), roots = new Set<string>(), shaped = new Map<string, boolean>();
  const reportOwners = new WeakSet<object>(), reportFingerprints = new WeakMap<object, string>();
  scan: for (const text of spans) {
    if (seen.has(text)) continue; // the same span text again: same tree, nothing new to walk
    seen.add(text);
    let value: unknown;
    try { value = JSON.parse(text); } catch { hidden = true; continue; }
    // Every container of the tree, iteratively, with its depth: an answer wrapped inside another object is still seen.
    // The whole span is walked (and depth-checked) before any node is serialised, so a too-deep subtree under an
    // answer-shaped node fails closed instead of overflowing JSON.stringify (follow-up B1).
    const stack: Array<[object, number]> = [[value as object, 1]], found: Record<string, unknown>[] = [];
    let hasLossyReport = false;
    for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
      const [node, level] = entry;
      if (level > MAX_DEPTH || (record(node) && ++nodes > MAX_NODES)) { hidden = true; break scan; }
      // Only an established strict execute envelope owns an opaque report subtree. Orphan artifacts grant no opacity.
      if (accepts.opaqueTaskResult && record(node) && Object.hasOwn(node, "result") && accepts(node) && record(node.result)) reportOwners.add(node.result);
      if (strictExecution && record(node) && accepts(node)) reportOwners.add(record(node.result) && Object.keys(node).length === 1 ? node.result : node);
      const opaque = record(node) && reportOwners.has(node) && Object.hasOwn(node, "taskResult");
      if (opaque) {
        const original = node.taskResult, bounded = boundedTaskResult(original);
        const lossy = record(bounded) && bounded.schema === "ccloop-task-result-invalid-v1" &&
          !(record(original) && Object.keys(original).length === 3 && original.schema === bounded.schema && original.reason === bounded.reason && original.diagnostic === bounded.diagnostic);
        if (lossy) { reportFingerprints.set(node, canonicalJsonHash(original)); hasLossyReport = true; }
        node.taskResult = bounded;
      }
      // Reported decisions and debug (spec 2026-10-20 §4.1, review I1) are opaque under an established execute node too:
      // an agent's decision or debug object may carry a key that names an answer field, and must not make a second
      // candidate. Their size is bounded later by dropUnreported.
      const owner = record(node) && reportOwners.has(node);
      const children = owner ? Object.entries(node).filter(([key]) => !OPAQUE_REPORT_KEYS.has(key)).map(([, item]) => item) : Object.values(node);
      for (const item of children) if (item !== null && typeof item === "object") stack.push([item, level + 1]);
      if (record(node) && accepts.keys.some((key) => Object.hasOwn(node, key))) found.push(node);
    }
    for (const node of found) {
      if (shaped.size >= 2) break;
      // Lossy diagnostics are presentation data: compare original report identities, independent of prefix order.
      const semantic = strictExecution && record(node) && Object.keys(node).length === 1 && Object.hasOwn(node, "result") && accepts(node) ? node.result : node;
      const key = hasLossyReport ? "sha256:" + canonicalJsonHash(semantic, reportFingerprints) : JSON.stringify(semantic, sortKeys);
      if (!shaped.has(key)) {
        const ok = accepts(node);
        shaped.set(key, ok);
        if (ok) answer = node;
      }
    }
    roots.add(hasLossyReport ? "sha256:" + canonicalJsonHash(value, reportFingerprints) : JSON.stringify(value, sortKeys));
  }
  const counts = { candidates: roots.size, valid: [...shaped.values()].filter(Boolean).length };
  const unique = !hidden && shaped.size === 1 && counts.valid === 1;
  return { extraction: unique ? { method: "candidate", value: answer, ...counts } : { method: "none", ...counts }, hidden };
}
export function extractFinalObject(final: string, accepts: PhaseAcceptor): FinalExtraction {
  return scanFinalMessage(final, accepts).extraction;
}
