import { executionSchema, scanFinalMessage, type PhaseAcceptor } from "./codex/protocol.js";
import type { ExecuteAnswer } from "./types.js";
import { dropUnreported } from "./reportedDecisions.js";
import { causeDetail, type ExecuteAnswerForm } from "./failureCause.js";
import { z, type ZodIssue } from "zod";
/**
 * The decoders a saved result can name. One captured by a decoder is replayed by it, refusals included (spec
 * 2026-12-26-observed-execution-design.md §2.1): `strict-execution-v1` is frozen, and new captures name the live one.
 */
export const EXECUTION_DECODERS = ["strict-execution-v1", "execute-answer-v2"] as const;
export type ExecutionDecoder = (typeof EXECUTION_DECODERS)[number];
export const EXECUTION_NORMALIZER_VERSION = "execute-answer-v2" satisfies ExecutionDecoder;
type Diagnostic = { method:"whole"|"candidate"|"none"; candidates:number; valid:number; hidden:boolean; originalBytes:number };
export type ExecutionNormalization =
  | { status:"available"; execution:ExecuteAnswer; diagnostic:Diagnostic }
  | { status:"unavailable"; reason:"execution-format-invalid"|"execution-format-ambiguous-or-hidden"; diagnostic:Diagnostic };
const record = (x:unknown):x is Record<string,unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const unwrap = (value:unknown):unknown => record(value) && Object.keys(value).length===1 && Object.hasOwn(value,"result") ? value.result : value;
const ARCHIVED_KEYS=["result","changedFiles","diffPatch","commandOutputs","stdoutStderrLog","completionStatus","failureType","failureMessage"];
const report=z.unknown().optional();
// Only the two fields every answer has are checked. The rest is information: a slip in it does not cost the finished work.
// changedFiles and diffPatch are what the earlier answer reported; git says them now, so whatever is there is dropped.
const answerSchema=z.object({commandOutputs:z.array(z.string()),stdoutStderrLog:z.string(),taskResult:report,decisions:report,debug:report,flow:report,
  unfinished:report,changedFiles:report,diffPatch:report,completionStatus:report,failureType:report,failureMessage:report}).strict();
const UNFINISHED_LIMIT=4000;
const NOTHING_LEFT=/^(?:none|nothing|no|n\/a)?\.?$/i;
/** What the answer says is left undone: `unfinished`, or the partial outcome an agent was asked for before 2026-12-26. */
function leftUndone(value:Record<string,unknown>):string {
  const given=value.completionStatus==="partial"?value.unfinished??value.failureMessage??"the answer does not say what is left":value.unfinished;
  const text=(Array.isArray(given)?given.filter((line)=>typeof line==="string").join("\n"):typeof given==="string"?given:"").trim();
  return NOTHING_LEFT.test(text)?"":text.slice(0,UNFINISHED_LIMIT);
}
function readAnswer(value:unknown):ExecuteAnswer {
  const parsed=answerSchema.parse(value) as Record<string,unknown>;
  const {commandOutputs,stdoutStderrLog,taskResult,decisions,debug,flow}=parsed;
  const reported=Object.fromEntries(Object.entries({taskResult:taskResult??undefined,decisions,debug,flow}).filter(([,entry])=>entry!==undefined));
  const left=leftUndone(parsed);
  return {commandOutputs,stdoutStderrLog,...reported,...(left===""?{}:{completionStatus:"partial",failureType:parsed.failureType==="timeout"?"timeout":"error",failureMessage:left})} as ExecuteAnswer;
}
type Decoder={schema:{safeParse:(value:unknown)=>{success:boolean}};keys:readonly string[];read:(value:unknown)=>ExecuteAnswer};
const DECODERS:Record<ExecutionDecoder,Decoder>={
  "strict-execution-v1":{schema:executionSchema,keys:ARCHIVED_KEYS,read:(value)=>executionSchema.parse(value)},
  "execute-answer-v2":{schema:answerSchema,keys:[...ARCHIVED_KEYS,"unfinished"],read:readAnswer},
};
// #316: only the Codex execute boundary accepts a log as lines; all persisted results and other adapters remain string-only.
// #634, the mirror slip: a commandOutputs given as one string is one entry (a command and its output), never split on lines.
const codexBody=(value:unknown):unknown=>{
  const body=unwrap(value);
  if(!record(body))return body;
  const log=Array.isArray(body.stdoutStderrLog)&&body.stdoutStderrLog.every((line:unknown)=>typeof line==="string")?{stdoutStderrLog:body.stdoutStderrLog.join("\n")}:{};
  const outputs=typeof body.commandOutputs==="string"?{commandOutputs:[body.commandOutputs]}:{};
  return {...body,...log,...outputs};
};
/** Exact execute shapes only; the bounded scanner owns ambiguity and original report fingerprints. */
export function normalizeExecutionFinal(final:string,decoder:ExecutionDecoder=EXECUTION_NORMALIZER_VERSION):ExecutionNormalization {return normalize(final,DECODERS[decoder],unwrap);}
/** A Codex answer can report its output log as lines; the resulting execution still has the shared strict shape. */
export function normalizeCodexExecutionFinal(final:string,decoder:ExecutionDecoder=EXECUTION_NORMALIZER_VERSION):ExecutionNormalization {return normalize(final,DECODERS[decoder],codexBody);}
function normalize(final:string,{schema,keys,read}:Decoder,body:(value:unknown)=>unknown):ExecutionNormalization {
  const acceptor:PhaseAcceptor=Object.assign((value:unknown)=>schema.safeParse(body(value)).success,{keys,opaqueTaskResult:true});
  let whole:unknown, isWhole=false;
  try { whole=JSON.parse(final);isWhole=true; } catch { /* decorated */ }
  const {extraction,hidden}=scanFinalMessage(final,acceptor,true);
  const diagnostic:Diagnostic={method:extraction.method,candidates:"candidates" in extraction?extraction.candidates:1,valid:"valid" in extraction?extraction.valid:1,hidden,originalBytes:Buffer.byteLength(final,"utf8")};
  if (extraction.method === "candidate" && (!isWhole || acceptor(whole))) {
    return {status:"available",execution:dropUnreported(read(body(extraction.value))),diagnostic:{...diagnostic,method:isWhole?"whole":"candidate"}};
  }
  return {status:"unavailable",reason:hidden||diagnostic.valid>0?"execution-format-ambiguous-or-hidden":"execution-format-invalid",diagnostic};
}

/**
 * Orca tester #347: the structure of a refused execute final, for its failure cause (failureCause.ts executeAnswerCause):
 * from the normalization's own diagnostic (an object holding an execute answer key ⇒ candidates; unparseable brace text ⇒
 * hidden) and whether the whole final is JSON. A null or blank final is `absent`.
 */
export function executeAnswerForm(final:string|null, diagnostic:{candidates:number;hidden:boolean}|null):ExecuteAnswerForm {
  const bytes=final===null?0:Buffer.byteLength(final,"utf8");
  if (final===null||final.trim()==="") return {form:"absent",bytes};
  try { JSON.parse(final); return {form:"json",bytes}; } catch { /* not whole JSON */ }
  const scanned=diagnostic??normalizeExecutionFinal(final).diagnostic;
  return {form:scanned.candidates>0?"json":scanned.hidden?"broken":"prose",bytes};
}

/**
 * What the strict execute shape refused in a final that is one JSON object, for diagnosis only -- the normalizer alone
 * decides acceptance (Orca tester issues 125/158).
 */
export function executionShapeIssues(final:string):ZodIssue[] {
  let value:unknown;
  try { value=JSON.parse(final); } catch { return []; }
  value=unwrap(value);
  const parsed=answerSchema.safeParse(value);
  return parsed.success?[]:parsed.error.issues;
}

/**
 * Orca tester issue #274: the field the strict execute shape refused, with what it expected and what it received when zod
 * says so (a wrong type, a missing field). At most 8, for the call's execution-format-issues.json.
 */
export type ExecutionFormatField = { path:string; expected?:string; received?:string; message:string };
export function executionFormatFields(final:string):ExecutionFormatField[] {
  return executionShapeIssues(final).slice(0,8).map((issue)=>{
    const path=issue.path.join("."), message=causeDetail(issue.message);
    if (issue.code==="invalid_type") return {path,expected:issue.expected,received:issue.received,message};
    return {path,message};
  });
}
/** The first refused field as one bounded line, e.g. `commandOutputs: expected array, received string`; null when none. */
export function executionFormatFieldDetail(fields:readonly ExecutionFormatField[]):string|null {
  const first=fields[0];
  if (first===undefined) return null;
  return causeDetail(`${first.path===""?"(top level)":first.path}: ${first.expected===undefined?first.message:`expected ${first.expected}, received ${first.received}`}`.replace(/[\r\n]+/g," "));
}

import type { ModelUsageV1 } from "../control/usage.js";
import type { UsageEvidence } from "./types.js";
/** Only constructed after successful process/stream/usage validation, never from provider claims. */
export class ExecutionFormatFailure extends Error {
  constructor(message:string, readonly evidenceDir:string, readonly observedTokens:number,
    readonly usageEvidence:UsageEvidence, readonly modelUsage:ModelUsageV1[]|undefined,
    readonly normalization:ExecutionNormalization) {
    super(message); this.name="ExecutionFormatFailure";
  }
}
