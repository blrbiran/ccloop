import { execFile, spawn } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { readAgentCatalog } from "../../agents/agentCatalog.js";
import type { InstallationV1 } from "../../agents/types.js";
import { CodexPhaseIsolationRefused, codexPhaseIsolation } from "./codexPhaseIsolation.js";
import { withCodexSkillLinks } from "./codexSkills.js";
import type { AttemptContext, HandoffDirs } from "../types.js";
import { codexToolRow, effectiveIdleTimeoutMs, IdleWatch, type IdleSnapshotV1 } from "../idleWatch.js";
import { attachOutcomeStream, CappedLineFile, jsonLine, LineSplitter, ObservedTranscriptFile, STDOUT_HARD_LIMIT } from "../streamLines.js";
import { CodexStream } from "./codexStream.js";
import { executeWireJsonSchema, phaseJsonSchema, type CodexConfig, type CodexPhase } from "./protocol.js";
import { codexToolRuleNetworkSetting } from "../../agents/codexNetworkConfig.js";
import { codexToolRuleArgs } from "../toolRules.js";
import { CodexLiveObserver, retryFailedSessionDeletions } from "./liveUsage.js";

// Task handoffs (Orca follow-up G §10.2): the output directory is written on execute only; codex reads anywhere.
// Saved-result recovery expects exactly these arguments from the source envelope's work.handoff (Orca V11/O19 regression).
export function codexHandoffArgs(phase:CodexPhase|"single-call",handoff:HandoffDirs|undefined):string[] {
  return phase==="execute"&&handoff!==undefined?["--add-dir",handoff.outputDir]:[];
}

// Every-agent requirement chain (Orca spec 2026-10-15 §6.1): a single call brings its own argv, environment and schema.
export type PhaseRequest = {phase:CodexPhase|"single-call";prompt:string;context:AttemptContext;
  spawn?:{args:(paths:{schemaPath:string;finalPath:string})=>string[];env:NodeJS.ProcessEnv;schema:Record<string,unknown>;
    // Orca tester issue 122: the single call's installation asks for the shape in the prompt (its args then omit --output-schema).
    promptSchema?:boolean};
  // Orca #122: a phase call sent again in prompt mode after the provider refused its --output-schema (codexAdapter.ts).
  promptSchema?:true};
/**
 * Orca tester issue 122 (session 3cfc2e73): an installation with `structuredOutput: "prompt"` sends no `--output-schema`;
 * the schema that would have gone there (schema.json, still written) follows the prompt after this line -- the OMP single
 * call's wording (phasePrompt.ts) -- and the answer goes through the same decoders, so a wrong shape fails as before.
 */
export const PROMPT_SCHEMA_LINE="Reply with exactly one JSON object that satisfies the JSON Schema below, and nothing else: no prose before or after it.";
export type PhaseOutcome = {
  reason:"completed"|"aborted"|"timeout"|"stalled"|"spawn-error"|"exit-error"|"output-limit"|"io-error"|`codex-skills-${string}`|`codex-phase-isolation-${string}`;
  code:number|null;signal:NodeJS.Signals|null;final:string|null;evidenceDir:string;
  /**
   * Live transcript (Orca spec 2026-10-23 §10.2.3): the call's stdout as the adapter reads it, folded line by line while the
   * call ran; the stream itself is never kept. Not enumerable, so outcome.json is unchanged.
   */
  readonly stream:CodexStream;
  /**
   * The recorded events.jsonl evidence, read from disk on access (plan D4): the call's whole stdout when that was at most
   * 16 MiB, otherwise its first complete lines up to 16 MiB (stdoutTruncated in outcome.json). No ccloop code reads it; the
   * decoders read `stream`. Not enumerable.
   */
  readonly events:string;
  // Orca handoff delivery C-3: usage observed in the stdout of a phase that did not complete; null otherwise.
  observedTokens:number|null;
  /** In-memory only: the exact launched thread's rollout watermark, kept separate from retry usage accounting. */
  liveUsageTokens?:number;
  // Failure causes (ccloop spec 2026-10-21 §3 "Every kind"): the errno of a spawn that failed, so ENOENT is executable-missing.
  spawnErrno?:string;
  // Orca tester issue 125 (session 3cfc2e73): a no-MCP-list refusal carries the MCP probe's own reason (outcome.json too).
  refusalDetail?:string;
  cleanupError?:string;
};
// The cap on events.jsonl, stderr and final.json. stdout itself is stopped only at STDOUT_HARD_LIMIT (live transcript §11.1).
const LIMIT=16*1024*1024;
const execFileAsync=promisify(execFile);
// Codex phase isolation (ccloop spec 2026-10-18 §3.3, Orca session 3d229487): with an `installation` (production, through
// codexDescriptor.createAdapter) a phase reads the installation's catalog under its own deadline and runs in the single
// call's private HOME/CODEX_HOME pair with CODEX_PHASE_CONFIG, the MCP servers off and the real HOME for its commands, or is
// refused before spawn (`codex-phase-isolation-*`, outcome.json names it). Without one (the legacy path and every single
// call, which brings its own spawn) nothing changes.
export async function runCodexPhase(config:CodexConfig, request:PhaseRequest, extraEnv?:Record<string,string>, codexSkillsDir?:string, installation?:InstallationV1):Promise<PhaseOutcome> {
  const {context,phase}=request;
  const root=join(context.runDir,"codex",String(context.attempt),phase);
  await mkdir(root,{recursive:true,mode:0o700});
  const evidenceDir=await mkdtemp(join(root,"call-"));
  const stream=new CodexStream();
  const result=attachOutcomeStream({reason:"completed",code:null,signal:null,final:null,evidenceDir,observedTokens:null} as PhaseOutcome,evidenceDir,stream);
  let transcriptTruncatedAt:number|null=null,transcriptError:string|undefined;
  const save=async(name:string,data:string)=>writeFile(join(evidenceDir,name),data,{mode:0o600});
  const schemaPath=join(evidenceDir,"schema.json"),finalPath=join(evidenceDir,"final.json");
  const promptSchema=request.spawn!==undefined?request.spawn.promptSchema===true:request.promptSchema===true||installation?.structuredOutput==="prompt";
  const args=request.spawn!==undefined?[...config.command.slice(1),...request.spawn.args({schemaPath,finalPath})]:[...config.command.slice(1),"exec","--json",...(installation===undefined?["--ephemeral"]:[]),"--color","never","--model",config.model,
    "--sandbox",phase==="execute"?config.sandbox:"read-only","-C",context.worktreePath,
    // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.5, §19.2 P5): the extra worktrees, writable on execute only.
    ...(phase==="execute"?(context.extraWorktrees??[]).flatMap(extra=>["--add-dir",extra.worktreePath]):[]),
    ...codexHandoffArgs(phase,context.handoff),
    ...(promptSchema?[]:["--output-schema",schemaPath]),"-o",finalPath,"-"];
  let isolation:{home:string|null;codexHome:string|null;catalogError:string|null}|undefined;
  let spawnEnv:NodeJS.ProcessEnv={...process.env,...extraEnv};
  let live:CodexLiveObserver|undefined;
  let stderr="", logsCreated=false;
  let ioError:string|undefined;
  let stdoutTruncated=false,stderrTruncated=false,finalTruncated=false;
  // Activity watchdog (spec 2026-10-21 §2.3): recorded in outcome.json when the call was stopped as stalled.
  let idle:IdleSnapshotV1|null=null;
  const persist=async()=>{
    if(!logsCreated){await save("events.jsonl","");await save("transcript.jsonl","");await save("stderr.log",stderr);}
    await save("outcome.json",JSON.stringify({...result,final:undefined,executable:config.command[0],args,ioError,stdoutTruncated,stderrTruncated,finalTruncated,transcriptTruncatedAt,transcriptError,...(isolation===undefined?{}:{isolation}),...(result.reason==="stalled"&&idle!==null?{idle}:{})},null,2));
    return result;
  };
  if(context.abortSignal?.aborted){result.reason="aborted";return persist();}
  const timeout=Math.min(config.timeoutMs,context.state.budgetSnapshot.timeRemainingMs);
  if(timeout<=0){result.reason="timeout";return persist();}
  let childTimeout=timeout;
  if(installation!==undefined) {
    // Spec §3.3 "Where the MCP list comes from": read on every phase through the catalog cache, inside the phase deadline.
    // An abort or the deadline landing during the read is reported as such, not as a refusal (plan Review Focus 5).
    const deadline=Date.now()+timeout;
    const readCatalog=()=>readAgentCatalog(installation,{deadline,signal:context.abortSignal,log:line=>{process.stderr.write(line+"\n");}});
    let catalog=await readCatalog();
    // Orca tester #465: parallel tasks' first phases probe `codex mcp list` together and one transient failure was refused
    // as final. A missing list is read once more (a missing list is never cached, so this probes again) after a short
    // backoff inside the deadline; a list that stays missing is refused as before.
    if(catalog.codexMcpServers===null&&!context.abortSignal?.aborted&&deadline-Date.now()>2_000){
      await new Promise(resolve=>setTimeout(resolve,250+Math.floor(Math.random()*500)));
      if(!context.abortSignal?.aborted)catalog=await readCatalog();
    }
    isolation={home:null,codexHome:null,catalogError:catalog.catalogError};
    if(context.abortSignal?.aborted){result.reason="aborted";return persist();}
    if(Date.now()>=deadline){result.reason="timeout";return persist();}
    try {
      const isolated=await codexPhaseIsolation({installation,mcpServers:catalog.codexMcpServers,runDir:context.runDir,attempt:context.attempt,env:process.env});
      isolation={home:isolated.home,codexHome:isolated.codexHome,catalogError:catalog.catalogError};
      args.splice(args.length-1,0,...isolated.args);
      spawnEnv={...spawnEnv,HOME:isolated.home,CODEX_HOME:isolated.codexHome};
      live=new CodexLiveObserver(isolated.codexHome,config.command,spawnEnv,evidenceDir,
        {runId:context.runId??context.contract?.objective.taskId??"",attempt:context.attempt,phase:phase as CodexPhase},context.onObservedUsage,isolated.source);
    } catch(error) {
      if(!(error instanceof CodexPhaseIsolationRefused))throw error;
      // Spec §3.5: refused before spawn and before any skill link (plan Review Focus 3); final, booked 0 by the adapter.
      isolation={home:error.pair?.home??null,codexHome:error.pair?.codexHome??null,catalogError:catalog.catalogError};
      result.reason=error.reason;
      // Orca tester #465: a probe that threw as a whole names its error too (it lands in catalogError, not mcpError).
      if(error.reason==="codex-phase-isolation-no-mcp-list"){const detail=catalog.mcpError??catalog.catalogError??undefined;if(detail!==undefined)result.refusalDetail=detail;}
      return persist();
    }
    // Orca tester #349 (human's ruling 「下一轮再删」): the run's next codex phase retries, once, a deletion an earlier call of
    // this run recorded as failed. Housekeeping: whatever happens here never changes this phase's outcome.
    await retryFailedSessionDeletions(context.runDir);
    childTimeout=deadline-Date.now();
  }
  // Per-contract tool rules (spec 2026-10-22 §4 codex): the rules' -c pairs join the phase's, before the trailing `-`.
  // The person's config.toml is read only when it decides something (network:true on a workspace-write execute).
  const toolRules=request.spawn===undefined?context.contract?.executionPolicy?.toolRules:undefined;
  if(toolRules!==undefined&&phase!=="single-call") {
    const setting=await codexToolRuleNetworkSetting(toolRules.network,phase,config.sandbox,installation,extraEnv);
    const ruleArgs=codexToolRuleArgs(toolRules,phase,config.sandbox,setting);
    if(ruleArgs.length>0)args.splice(args.length-1,0,...ruleArgs);
  }
  const wireBusinessSchema=request.spawn?.schema??(phase==="execute"?executeWireJsonSchema():phaseJsonSchema(phase as CodexPhase));
  const wireSchema=phase==="execute"?{type:"object",properties:{result:wireBusinessSchema},required:["result"],additionalProperties:false}:wireBusinessSchema;
  await save("schema.json",JSON.stringify(wireSchema));
  const prompt=promptSchema?`${request.prompt}\n\n${PROMPT_SCHEMA_LINE}\n${JSON.stringify(wireSchema)}`:request.prompt;
  // Pre-create files with private permissions before handing paths to the CLI.
  await save("final.json","");await save("events.jsonl","");await save("transcript.jsonl","");await save("stderr.log","");logsCreated=true;
  const runChild = async () => new Promise<void>(resolve=>{
    // Live transcript (spec §10.2.1-§10.2.3, §11.1): stdout goes to the 16 MiB evidence file and the 128 MiB transcript, each
    // cut at a line end, and through the line folds; only the 1 GiB hard limit stops the agent for its output.
    // Review I1: both records are opened before anything is spawned; a record that cannot be opened is io-error with no child.
    let events:CappedLineFile,transcript:ObservedTranscriptFile;
    try{events=new CappedLineFile(join(evidenceDir,"events.jsonl"),LIMIT);}catch(e){ioError=String(e);result.reason="io-error";resolve();return;}
    try{transcript=new ObservedTranscriptFile(join(evidenceDir,"transcript.jsonl"));}catch(e){events.close();ioError=String(e);result.reason="io-error";resolve();return;}
    const child=spawn(config.command[0],args,{cwd:context.worktreePath,detached:true,stdio:["pipe","pipe","pipe"],env:request.spawn?.env??spawnEnv});
    const err=new StringDecoder("utf8");
    let outBytes=0,errBytes=0,done=false,exited=false;
    // Orca tester #397: one descriptor for the call's stderr.log instead of open+write+close per chunk. The file was
    // pre-created above, so its mode is unchanged and chunks land in the order they arrive.
    let stderrFd:number|undefined;
    let killTimer:NodeJS.Timeout|undefined,drainTimer:NodeJS.Timeout|undefined;
    // ESRCH: the group is gone. EPERM: on macOS kill() answers EPERM for a group whose members have all died but are not yet
    // reaped -- the window between the grace SIGKILL and finish()'s own SIGKILL. Nothing is left to signal in either case;
    // treating EPERM as io-error rewrote a stall, timeout or abort already decided (Orca session f2558b8e; same class as 50cdc72).
    const kill=(signal:NodeJS.Signals)=>{if(child.pid!==undefined){try{process.kill(-child.pid,signal);}catch(e){const code=(e as NodeJS.ErrnoException).code;if(code!=="ESRCH"&&code!=="EPERM"){ioError=String(e);result.reason="io-error";}}}};
    const finish=()=>{
      if(done)return;done=true;
      kill("SIGKILL");
      clearTimeout(timer);clearTimeout(killTimer);clearTimeout(drainTimer);watch.stop();
      context.abortSignal?.removeEventListener("abort",abort);
      splitter.end();stderr+=err.end();
      events.close();try{transcript.close();}catch(e){transcriptError??=String(e);}
      // Every accepted chunk is already on disk; a failing close cannot change that.
      try{if(stderrFd!==undefined)closeSync(stderrFd);}catch{/* nothing left to record */}finally{stderrFd=undefined;}
      stdoutTruncated||=events.truncatedAt!==null;transcriptTruncatedAt=transcript.truncatedAt;
      child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();
      // close resolves the phase only after pipes and the child have settled.
    };
    const stop=(reason:PhaseOutcome["reason"])=>{
      if(done||killTimer)return;
      if(result.reason==="completed")result.reason=reason;
      kill("SIGTERM");
      if(!killTimer)killTimer=setTimeout(()=>{kill("SIGKILL");finish();},config.killGraceMs);
    };
    const abort=()=>stop("aborted");
    const timer=setTimeout(()=>stop("timeout"),childTimeout);
    // Activity watchdog (spec 2026-10-21 §2.2 codex): stdout/stderr bytes are activity; tool items suspend the clock.
    const watch=new IdleWatch(effectiveIdleTimeoutMs(config),()=>{idle=watch.snapshot();stop("stalled");},context.idleLedger);
    const splitter=new LineSplitter(line=>{const parsed=jsonLine(line);stream.push(parsed);if(parsed.kind==="row"){
      try { live?.started(parsed.row); } catch(error) { ioError=String(error);stop("io-error"); }
      codexToolRow(parsed.row,watch);
    }});
    watch.start();
    child.on("error",(e:NodeJS.ErrnoException)=>{result.reason="spawn-error";if(typeof e.code==="string")result.spawnErrno=e.code;finish();});
    child.stdin.on("error",(e)=>{ioError=String(e);if(!exited)stop("io-error");});
    child.stdout.on("data",(b:Buffer)=>{
      if(done)return;
      outBytes+=b.length;watch.activity();
      if(outBytes>STDOUT_HARD_LIMIT){stdoutTruncated=true;stop("output-limit");return;}
      // Review I2: each record in its own try. The evidence is what saved-result recovery reads, so losing it stops the call
      // (as before); losing the live view's transcript only stops recording it (spec §4.2: the cap, and so a failure of the
      // transcript, never stops the agent) and is named in outcome.json.
      try{events.write(b);}catch(e){ioError=String(e);stop("io-error");}
      try{transcript.write(b);}catch(e){transcriptError??=String(e);}
      splitter.write(b);
    });
    child.stderr.on("data",(b:Buffer)=>{
      if(done)return;
      const kept=b.subarray(0,Math.max(0,LIMIT-errBytes));errBytes+=b.length;
      try{
        stderrFd??=openSync(join(evidenceDir,"stderr.log"),"a");
        for(let offset=0;offset<kept.length;)offset+=writeSync(stderrFd,kept,offset,kept.length-offset);
      }catch(e){ioError=String(e);stop("io-error");}
      watch.activity();
      stderr+=err.write(kept);if(errBytes>LIMIT){stderrTruncated=true;stop("output-limit");}
    });
    child.on("exit",(code,signal)=>{
      exited=true;result.code=code;result.signal=signal;
      if(result.reason==="completed"&&(code!==0||signal!==null))result.reason="exit-error";
      if(!done)drainTimer=setTimeout(finish,1000);
    });
    child.on("close",()=>{finish();resolve();});
    context.abortSignal?.addEventListener("abort",abort,{once:true});
    if(context.abortSignal?.aborted)abort();
    child.once("spawn",()=>{
      void (async()=>{
        try {
          const {stdout}=await execFileAsync("ps",["-o","lstart=","-p",String(child.pid)],{env:{...process.env,TZ:"UTC",LC_ALL:"C"},timeout:1000});
          if(!stdout.trim())throw new Error("process identity unavailable");
          const registration={pid:child.pid!,pgid:child.pid!,startedAt:stdout.trim(),phase};
          await save("process.json",JSON.stringify(registration,null,2));
          await context.onProcessRegistered?.(registration);
          if(!done&&result.reason==="completed")child.stdin.end(prompt);
        } catch(e) {ioError=String(e);stop("io-error");}
      })();
    });
  });
  try {
    if (codexSkillsDir === undefined) await runChild();
    else await withCodexSkillLinks(context.worktreePath,codexSkillsDir,runChild);
  } catch (error) {
    const reason = (error as Error).message;
    if (!reason.startsWith("codex-skills-")) throw error;
    result.reason = reason as `codex-skills-${string}`;
  }
  if(result.reason==="completed") {
    try {
      const file=await open(finalPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const s=await file.stat();
        if(!s.isFile())throw new Error("final is not a regular file");
        if(s.size>LIMIT){finalTruncated=true;result.reason="output-limit";}else{
          // Live transcript (criterion L7): read in 64 KiB pieces, still at most LIMIT+1 bytes, instead of allocating a
          // 16 MiB buffer for every final message.
          const parts:Buffer[]=[];let length=0;
          while(length<LIMIT+1){const piece=Buffer.alloc(Math.min(64*1024,LIMIT+1-length));const {bytesRead}=await file.read(piece,0,piece.length,null);if(!bytesRead)break;parts.push(piece.subarray(0,bytesRead));length+=bytesRead;}
          if(length>LIMIT){finalTruncated=true;result.reason="output-limit";}
          else if(length===0)result.reason="io-error";
          else result.final=Buffer.concat(parts,length).toString("utf8");
        }
      }finally{await file.close();}
    }catch{result.reason="io-error";}
  }
  if(result.reason!=="completed")result.observedTokens=stream.turnUsage.value();
  // Delete only after the process and its pipes have closed; a failed deletion remains visible and blocks completion.
  // *** ERRATUM (Orca tester #349, session 4389b15f, 2026-11-18): "blocks completion" no longer holds -- a failed deletion
  // is recorded (session-cleanup-failed.json) and the phase keeps its outcome; what still reaches the catch below (a
  // broken rollout read, an evidence write) is classified cleanup-failed by the adapter. ***
  // The observer drains the exact launched rollout before deleting its session; keep its independent watermark out of stdout accounting.
  const rememberLiveUsage=(tokens:number|null)=>{if(tokens!==null)Object.defineProperty(result,"liveUsageTokens",{value:tokens,enumerable:false,configurable:true});};
  try { rememberLiveUsage(await live?.finish()??null); }
  catch(error){rememberLiveUsage(live?.watermark??null);ioError=String(error);result.cleanupError=ioError;result.observedTokens=stream.turnUsage.value();result.reason="io-error";}
  return persist();
}
