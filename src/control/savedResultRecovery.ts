import {budgetAmountSchema} from "../budget/tokenPolicy.js";
import {usageLedgerSchema} from "./usage.js";
import { z } from "zod";
import { artifactRefSchema, recoveryOfSchema, idSchema, type LoopStartEnvelope } from "./protocol.js";
const safe=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), positive=safe.refine(n=>n>0), hash=z.string().regex(/^[a-f0-9]{64}$/);
const amount=z.object({tokens:safe,activeMs:safe,attempts:safe,sessions:safe}).strict();
const policyBase={contractHash:hash,authority:artifactRefSchema};
const reservationSchema=z.object({runId:idSchema,revision:safe,workAllocationId:idSchema,handoffAllocationId:idSchema}).strict();
const fundingBase={inheritedUsage:amount,reservation:reservationSchema};
export const recoveryFundingSchema=z.discriminatedUnion("kind",[
 z.object({...fundingBase,kind:z.literal("legacy-fresh-grant-v1"),historicalPolicy:z.object({...policyBase,accountingMode:z.literal("finite-legacy"),authoredWork:amount}).strict(),freshGrant:z.object({work:amount,handoff:amount}).strict(),fundedTotal:amount}).strict(),
 z.object({...fundingBase,kind:z.literal("optional-cumulative-v1"),historicalPolicy:z.object({...policyBase,accountingMode:z.literal("optional-v1"),authoredWork:budgetAmountSchema}).strict(),freshGrant:z.object({work:budgetAmountSchema,handoff:amount}).strict(),fundedTotal:budgetAmountSchema}).strict(),
]);
export type RecoveryFunding=z.infer<typeof recoveryFundingSchema>;
export const recoveryPolicyAuthoritySchema=z.object({schema:z.literal("ccloop-recovery-policy-authority-v1"),groupId:idSchema,workItemId:idSchema,taskId:idSchema,sourceRunId:idSchema,
 contractHash:hash,accountingMode:z.enum(["finite-legacy","optional-v1"]),authoredWork:budgetAmountSchema}).strict();
export const savedResultAdmissionSchema=z.object({
 schema:z.literal("ccloop-saved-result-admission-v1"),revision:safe,funding:recoveryFundingSchema,
 source:z.object({groupId:idSchema,workItemId:idSchema,taskId:idSchema,runId:idSchema,generation:positive,graphVersion:safe,targetVersion:safe,executionId:idSchema,envelopeHash:hash}).strict(),
 recoveryOf:recoveryOfSchema,contractHash:hash,
 claim:z.object({runId:idSchema,generation:positive,commandId:idSchema,ownerToken:idSchema,configHash:hash}).strict(),
 currentRunId:idSchema,
 predecessor:z.object({runId:idSchema,recoveryOf:recoveryOfSchema,outcome:z.literal("interrupted"),record:artifactRefSchema}).strict().nullable(),
 accounting:z.object({work:amount,handoff:amount,highWater:safe,report:artifactRefSchema,stopProof:artifactRefSchema,
  settlement:artifactRefSchema.nullable(),receipt:artifactRefSchema.nullable()}).strict(),
}).strict();
export type SavedResultAdmission=z.infer<typeof savedResultAdmissionSchema>;
export const savedResultPackageSchema=z.object({schema:z.literal("ccloop-saved-result-package-v1"),
 authorityKind:z.enum(["execution-format-failure-v1","legacy-published-candidate-v1","execution-complete-before-verification-v1","execution-without-final-v1","legacy-published-candidate-v2"]),source:artifactRefSchema,admission:artifactRefSchema,
 artifacts:z.array(z.object({ref:artifactRefSchema,file:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)}).strict()).max(20000),
}).strict();
export type SavedResultPackage=z.infer<typeof savedResultPackageSchema>;
export const savedResultFenceSchema=z.object({schema:z.literal("ccloop-saved-result-fence-v1"),
 admissionHash:hash,packageHash:hash,runId:idSchema,generation:positive,revision:safe,currentRunId:idSchema,status:z.literal("admitted")}).strict();
export type SavedResultFence=z.infer<typeof savedResultFenceSchema>;
export type SavedResultEligibility={status:"unavailable";reason:string}|{status:"eligible";authorityKind:SavedResultPackage["authorityKind"];normalizedExecutionHash:string}|{status:"eligible";authorityKind:"execution-without-final-v1";verificationOnly:true};


import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {lstat,open,readdir,realpath,mkdtemp,writeFile,rm,mkdir,chmod} from "node:fs/promises";
import {dirname,isAbsolute,join} from "node:path";
import {tmpdir} from "node:os";
import {execFile,spawn} from "node:child_process";
import {promisify} from "node:util";
import {canonicalHash,startEnvelopeSchema,type ArtifactRefV1} from "./protocol.js";
import {loopContractSchema,type LoopContract} from "../contract/schema.js";
import {parseMaterializedAgentConfig,agentConfigHash} from "../agents/materialize.js";
import {normalizeCodexExecutionFinal,normalizeExecutionFinal} from "../runtime/executionNormalizer.js";
import {decodeCodexResult,decodeCodexUsage,archivedExecuteWireJsonSchema,phaseJsonSchema} from "../runtime/codex/protocol.js";
import {CODEX_PHASE_CONFIG,CODEX_PHASE_CONFIG_BEFORE_LOGIN_SHELL} from "../agents/codexIsolation.js";
import {codexPhaseConfigArgs} from "../runtime/codex/codexPhaseIsolation.js";
import {addressableMcpServer} from "../runtime/codex/codexSingleCall.js";
import {codexHandoffArgs} from "../runtime/codex/runCodexPhase.js";
import {codexToolRuleArgs} from "../runtime/toolRules.js";
import {exhaustedCompletionSchema,executionFormatFailureSchema,executionSnapshotSchema,ompWithoutFinalCompletionSchema} from "./savedResultEvidence.js";
import {foldText} from "../runtime/streamLines.js";
import {OmpStream} from "../runtime/omp/ompStream.js";
import {ompPhaseTools} from "../runtime/omp/phasePrompt.js";
import {safeTaskResultPath} from "./taskResultEvidence.js";
import {createAttemptWorkspace} from "../workspace/worktreeManager.js";
import {snapshotV2Schema} from "./snapshotV2.js";
import type {AttemptPlan,ExecuteAnswer,ExecutionResult} from "../runtime/types.js";
const exec=promisify(execFile),digest=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
function fail(reason:string):never{throw new Error(reason);}
const same=(a:unknown,b:unknown)=>canonicalHash(a)===canonicalHash(b);

/** A later Codex phase carries only ccloop's fixed isolation flags, optional MCP disables and a resolved catalog path. */
function savedPhaseArgsMatch(outcome:{args?:unknown;isolation?:unknown},legacyArgs:unknown[],toolArgsVariants:readonly string[][],allowUnisolated=true):boolean {
 const args=outcome.args;
 if(!Array.isArray(args)||!args.every((value):value is string=>typeof value==="string")||!legacyArgs.every((value):value is string=>typeof value==="string"))return false;
 if(same(args,legacyArgs))return allowUnisolated&&outcome.isolation===undefined;
 const prefix=legacyArgs.slice(0,-1);
 if(args.at(-1)!=="-"||!same(args.slice(0,prefix.length),prefix))return false;
 const extra=args.slice(prefix.length,-1);
 if(extra.length%2!==0||extra.some((value,index)=>index%2===0&&value!=="-c"))return false;
 const values=extra.filter((_,index)=>index%2===1);
 const config=[CODEX_PHASE_CONFIG,CODEX_PHASE_CONFIG_BEFORE_LOGIN_SHELL].find(known=>same(values.slice(0,known.length),known));
 if(config===undefined||values.length<config.length+1)return false;
 const homeIndex=values.findIndex((value,index)=>index>=config.length&&value.startsWith("shell_environment_policy.set.HOME="));
 if(homeIndex<config.length)return false;
 const names=values.slice(config.length,homeIndex).map(value=>/^mcp_servers\.([A-Za-z0-9_-]+)\.enabled=false$/.exec(value)?.[1]??null);
 if(names.some(name=>name===null||!addressableMcpServer(name))||new Set(names).size!==names.length)return false;
 let home:unknown;
 try{home=JSON.parse(values[homeIndex]!.slice("shell_environment_policy.set.HOME=".length));}catch{return false;}
 if(typeof home!=="string"||!isAbsolute(home))return false;
 const trailing=values.slice(homeIndex+1),hasCatalog=trailing[0]?.startsWith("model_catalog_json=")===true;
 const catalog=hasCatalog?trailing[0]!:null;
 if(catalog!==null){try{const path=JSON.parse(catalog.slice("model_catalog_json=".length));if(typeof path!=="string"||!isAbsolute(path))return false;}catch{return false;}}
 const isolation=outcome.isolation as {home?:unknown;codexHome?:unknown}|null|undefined;
 if(!isolation||typeof isolation.home!=="string"||typeof isolation.codexHome!=="string"||!isAbsolute(isolation.home)||!isAbsolute(isolation.codexHome))return false;
 return toolArgsVariants.some(toolArgs=>same(args,[...prefix,...codexPhaseConfigArgs(names as string[],home,config),...(catalog===null?[]:["-c",catalog]),...toolArgs,"-"]));
}

/** The final answer and process proof can be intact while Codex omits usage; accounting still needs a later receipt. */
function rawExecutionTokensOf(events:string):number|null {
 try{return decodeCodexUsage(events,true).tokenUsage;}
 catch(error){
  if(error instanceof Error&&error.message==="codex-usage-unavailable")return null;
  if(error instanceof Error&&error.message==="codex-usage-invalid"){
   const completed=events.trim().split("\n").map(line=>JSON.parse(line) as {type?:unknown;usage?:unknown}).filter(row=>row.type==="turn.completed");
   if(completed.length===1&&(completed[0]!.usage===undefined||completed[0]!.usage===null))return null;
  }
  throw error;
 }
}
const oid=z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const path=z.string().refine(safeTaskResultPath);
const treeEntry=z.union([
 z.object({path,kind:z.literal("file"),mode:safe.max(0o777),ref:artifactRefSchema}).strict(),
 z.object({path,kind:z.literal("directory"),mode:safe.max(0o777)}).strict(),
]);
const SNAPSHOT_ENTRIES_MAX=10000;
const legacySnapshotSchema=z.object({version:z.literal(1),head:oid,bundle:artifactRefSchema,
 index:z.array(z.object({path,mode:z.enum(["100644","100755"]),oid,stage:z.literal(0),ref:artifactRefSchema}).strict()).max(SNAPSHOT_ENTRIES_MAX),
 tree:z.array(treeEntry).max(SNAPSHOT_ENTRIES_MAX),deleted:z.array(path).length(0),missing:z.array(z.string()).length(0)}).strict();
const archiveSchema=z.object({version:z.literal(1),runId:idSchema,sourceIdentity:z.object({dev:z.string(),ino:z.string(),birthtimeNs:z.string()}).strict(),
 logs:z.array(treeEntry).max(20000),snapshot:artifactRefSchema,missing:z.array(z.string()).length(0)}).strict();
type LegacySnapshot=z.infer<typeof legacySnapshotSchema>;
export interface LoadedSavedResult {
 input:LoopStartEnvelope; admission:SavedResultAdmission; manifest:SavedResultPackage; source:LoopStartEnvelope;
 plan:AttemptPlan; /** As its decoder read it: changedFiles and diffPatch only in an answer from before 2026-12-26. */ execution?:ExecuteAnswer&Partial<Pick<ExecutionResult,"changedFiles"|"diffPatch">>; verificationOnly:boolean; snapshot:LegacySnapshot; bytes:Map<string,Buffer>; originalBase:string; actualChangedPaths:string[]; bundleRefName?:string;
}
export async function savedGit(cwd:string,...args:string[]):Promise<Buffer>{
 const env={...process.env};for(const key of Object.keys(env))if(key.startsWith("GIT_"))delete env[key];
 return (await exec("/usr/bin/git",["--no-replace-objects","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",...args],{cwd,env,encoding:"buffer",maxBuffer:16*1024*1024,timeout:30000})).stdout;
}
async function assertPrivateAuthorityDirectory(root:string):Promise<void>{
 const metadata=await lstat(root);
 if(await realpath(root)!==root||!metadata.isDirectory()||metadata.isSymbolicLink()||(metadata.mode&0o7777)!==0o700
  ||typeof process.getuid!=="function"||metadata.uid!==process.getuid())fail("saved-result-package-path-invalid");
}
/** The largest file a saved-result package may hold (privateBytes); a v2 attempt blob is held to it too (review I4). */
const PACKAGE_FILE_MAX=12*1024*1024-1024;
async function privateBytes(root:string,file:string):Promise<Buffer>{
 await assertPrivateAuthorityDirectory(root);
 const target=join(root,file);if(await realpath(target)!==target)fail("saved-result-package-path-invalid");
 const before=await lstat(target,{bigint:true});
 if(!before.isFile()||before.nlink!==1n||(before.mode&0o7777n)!==0o600n||before.size>BigInt(PACKAGE_FILE_MAX))fail("saved-result-package-file-invalid");
 const handle=await open(target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);let bytes:Buffer;
 try{bytes=await handle.readFile();}finally{await handle.close();}
 const after=await lstat(target,{bigint:true});
 if(before.ino!==after.ino||before.dev!==after.dev||before.ctimeNs!==after.ctimeNs||before.size!==after.size)fail("saved-result-package-changed");
 return bytes;
}
function semantic(contract:LoopContract):unknown{
 const {repoPath:_repo,...context}=contract.context;
 const {tokenBudget:_tokens,maxAttempts:_attempts,totalRuntimeBudgetMs:_time,...executionPolicy}=contract.executionPolicy;
 return {...contract,context,executionPolicy};
}
export function boundSavedResultRuntime(source:LoopContract,actual:LoopContract,fundedWork?:RecoveryFunding["freshGrant"]["work"]):void{
 if(!same(semantic(source),semantic(actual)))fail("saved-result-runtime-contract-mismatch");
 if(fundedWork){
  if(actual.executionPolicy.tokenBudget!==fundedWork.tokens||actual.executionPolicy.maxAttempts!==fundedWork.attempts
   ||actual.executionPolicy.totalRuntimeBudgetMs!==fundedWork.activeMs)fail("saved-result-runtime-contract-mismatch");
 }else if(actual.executionPolicy.maxAttempts>source.executionPolicy.maxAttempts
  ||actual.executionPolicy.totalRuntimeBudgetMs>source.executionPolicy.totalRuntimeBudgetMs
  ||(source.executionPolicy.tokenBudget!==null&&(actual.executionPolicy.tokenBudget===null||actual.executionPolicy.tokenBudget>source.executionPolicy.tokenBudget)))fail("saved-result-runtime-contract-mismatch");
}
export async function assertSavedResultFence(input:LoopStartEnvelope,admission:SavedResultAdmission):Promise<void>{
 const recovery=input.savedResultRecovery!;
 let fence:SavedResultFence;
 try{fence=savedResultFenceSchema.parse(JSON.parse((await privateBytes(join(input.work.sourceDir,"control"),"recovery-fence.json")).toString()));}
 catch{fail("saved-result-source-stale");}
 if(!same(fence,{schema:"ccloop-saved-result-fence-v1",admissionHash:recovery.admissionHash,packageHash:recovery.packageHash,
  runId:input.claim.runId,generation:input.claim.generation,revision:admission.revision,currentRunId:admission.currentRunId,status:"admitted"}))fail("saved-result-source-stale");
}
async function loadPackage(input:LoopStartEnvelope,requireFence=true){
 if(input.protocol!==4||input.mode!=="verify-saved-result"||!input.savedResultRecovery||input.inputCheckpoint!==null)fail("saved-result-mode-invalid");
 const r=input.savedResultRecovery,root=r.packagePath;
 const inputRoot=join(input.work.sourceDir,"input");
 if(dirname(root)!==inputRoot)fail("saved-result-package-path-invalid");
 await assertPrivateAuthorityDirectory(inputRoot);
 const raw=await privateBytes(root,"package.json");if(digest(raw)!==r.packageHash)fail("saved-result-package-hash-mismatch");
 const manifest=savedResultPackageSchema.parse(JSON.parse(raw.toString())),bytes=new Map<string,Buffer>(),files=new Set(["package.json"]);
 for(const e of manifest.artifacts){
  if(files.has(e.file)||bytes.has(e.ref.artifactId))fail("saved-result-package-duplicate");files.add(e.file);
  const value=await privateBytes(root,e.file);if(digest(value)!==e.ref.hash)fail("saved-result-source-hash-mismatch");bytes.set(e.ref.artifactId,value);
 }
 if((await readdir(root)).some(name=>!files.has(name)))fail("saved-result-package-unmanifested");
 const get=(ref:ArtifactRefV1)=>{const b=bytes.get(ref.artifactId);if(!b||digest(b)!==ref.hash)fail("saved-result-source-hash-mismatch");return b;};
 const json=(ref:ArtifactRefV1)=>JSON.parse(get(ref).toString());
 if(manifest.admission.hash!==r.admissionHash||manifest.source.hash!==r.recoveryOf.capsuleHash)fail("saved-result-source-hash-mismatch");
 const admission=savedResultAdmissionSchema.parse(json(manifest.admission));
 if(!same(admission.recoveryOf,r.recoveryOf)||admission.contractHash!==input.contractHash||!same(admission.claim,{runId:input.claim.runId,generation:input.claim.generation,commandId:input.claim.commandId,ownerToken:input.claim.ownerToken,configHash:input.claim.configHash}))fail("saved-result-source-stale");
 for(const key of ["groupId","workItemId","taskId","graphVersion","targetVersion"] as const)if(admission.source[key]!==input.claim[key])fail("saved-result-source-stale");
 if(admission.source.runId!==r.recoveryOf.sourceRunId||admission.source.runId===input.claim.runId)fail("saved-result-source-stale");
 if(admission.predecessor===null){if(admission.currentRunId!==admission.source.runId)fail("saved-result-source-stale");}
 else {
  const p=admission.predecessor;
  if(p.runId!==admission.currentRunId||p.runId===admission.source.runId||!same(p.recoveryOf,r.recoveryOf))fail("saved-result-source-stale");
 }
 if(requireFence)await assertSavedResultFence(input,admission);
 else await assertPrivateAuthorityDirectory(join(input.work.sourceDir,"control"));
 return {manifest,bytes,get,json,admission};
}
async function validateSnapshot(snapshot:LegacySnapshot,get:(ref:ArtifactRefV1)=>Buffer,runId:string,attempt:number,base:string):Promise<string[]>{
 const root=await mkdtemp(join(tmpdir(),"saved-result-check-"));await chmod(root,0o700);
 try{
  await savedGit(root,"init","--bare","-q",`--object-format=${snapshot.head.length===64?"sha256":"sha1"}`);const bundle=join(root,"source.bundle");await writeFile(bundle,get(snapshot.bundle),{mode:0o600});
  await savedGit(root,"bundle","verify",bundle);
  const refs=(await savedGit(root,"bundle","list-heads",bundle)).toString().trim().split("\n");
  const expected=`${snapshot.head} refs/ccloop/${runId}/attempts/${attempt}`;
  if(!refs.includes(expected))fail("saved-result-legacy-ref-missing");
  if(!refs.includes(`${snapshot.head} HEAD`))fail("saved-result-snapshot-head-mismatch");
  await savedGit(root,"fetch","-q",bundle,`refs/ccloop/${runId}/attempts/${attempt}`);
  const parent=(await savedGit(root,"rev-list","--parents","-n","1",snapshot.head)).toString().trim().split(" ");
  if(parent.length!==2||parent[1]!==base)fail("saved-result-original-base-unavailable");
  const entries=(await savedGit(root,"ls-tree","-r","-z",snapshot.head)).toString().split("\0").filter(Boolean);
  const index=snapshot.index.map(e=>`${e.mode} blob ${e.oid}\t${e.path}`);
  if(!same(entries,index))fail("saved-result-snapshot-index-mismatch");
  const all=new Set<string>(),directories=new Set<string>();
  for(const e of snapshot.index){
   if(all.has(e.path))fail("saved-result-snapshot-path-invalid");all.add(e.path);
   const b=get(e.ref),objectHash=createHash(e.oid.length===64?"sha256":"sha1").update(Buffer.from(`blob ${b.length}\0`)).update(b).digest("hex");
   if(objectHash!==e.oid)fail("saved-result-snapshot-index-mismatch");
   const file=snapshot.tree.find(t=>t.path===e.path);
   if(!file||file.kind!=="file"||!get(file.ref).equals(b)||((file.mode&0o111)!==0)!==(e.mode==="100755"))fail("saved-result-snapshot-tree-mismatch");
   let p=dirname(e.path);while(p!=="."){directories.add(p);p=dirname(p);}
  }
  const seen=new Set<string>();for(const e of snapshot.tree){if(seen.has(e.path))fail("saved-result-snapshot-path-invalid");seen.add(e.path);if(e.kind==="file"?!all.has(e.path):!directories.has(e.path))fail("saved-result-snapshot-tree-mismatch");}
  for(const dir of directories)if(!snapshot.tree.some(e=>e.path===dir&&e.kind==="directory"))fail("saved-result-snapshot-tree-mismatch");
  return (await savedGit(root,"diff","--name-only","-z",base,snapshot.head)).toString().split("\0").filter(Boolean);
 }finally{await rm(root,{recursive:true,force:true});}
}
/**
 * Change-sized runs P1 (Orca spec 2026-11-19-change-sized-runs-design.md §5.5.4, §7; Orca #363 #366): a v2 archive holds the
 * attempt as a commit pinned at refs/orca/runs/<source> and a range bundle <base>..<ref>, readable only where the base is
 * (review C1: never an empty bare repository). It is verified in a temporary bare repository whose objects/info/alternates
 * borrows `repository`'s objects, so the base resolves and nothing is written to `repository`. The candidate is then given
 * the v1 shape -- its index from `ls-tree -r <attempt>`, its file bytes read from the bundle -- so materializeSavedResult and
 * the delivery checks read it unchanged, and the v1 schema's caps apply.
 */
async function validateSnapshotV2(value:unknown,get:(ref:ArtifactRefV1)=>Buffer,packaged:Map<string,Buffer>,runId:string,base:string,repository:string){
 const v2=snapshotV2Schema.parse(value);
 if(v2.missing.length)fail("saved-result-snapshot-partial");
 if(v2.bundle===null||v2.ref!==`refs/orca/runs/${runId}`)fail("saved-result-legacy-ref-missing");
 if(v2.base!==base)fail("saved-result-original-base-unavailable");
 const root=await mkdtemp(join(tmpdir(),"saved-result-v2-"));await chmod(root,0o700);
 try{
  let objects:string;
  try{objects=join((await savedGit(repository,"rev-parse","--path-format=absolute","--git-common-dir")).toString().trim(),"objects");}
  catch{fail("saved-result-original-base-unavailable");}
  await savedGit(root,"init","--bare","-q",`--object-format=${v2.objectFormat}`);
  await writeFile(join(root,"objects","info","alternates"),`${objects}\n`,{mode:0o600});
  const bundle=join(root,"source.bundle");await writeFile(bundle,get(v2.bundle),{mode:0o600});
  // A range bundle's only prerequisite is the base: a repository without it cannot verify the bundle.
  try{await savedGit(root,"bundle","verify","-q",bundle);}catch{fail("saved-result-original-base-unavailable");}
  const heads=(await savedGit(root,"bundle","list-heads",bundle)).toString().trim().split("\n");
  if(heads.length!==1||heads[0]!==`${v2.attempt} ${v2.ref}`)fail("saved-result-snapshot-head-mismatch");
  await savedGit(root,"-c","gc.auto=0","-c","maintenance.auto=false","fetch","-q","--no-tags",bundle,`${v2.ref}:refs/saved-result/attempt`);
  // Review I3 (controller ruling, reversible): as v1, the attempt must sit directly on the envelope's base. A run whose agent
  // committed inside its worktree records an attempt whose parent is that commit (attempt.base is attempt^, HEAD at capture,
  // not the run's start base): a continuation reads it, a recovery refuses it by this name. Checked before the head, so such
  // a capture (head = the agent's commit) is named for what it is.
  const parent=(await savedGit(root,"rev-list","--parents","-n","1",v2.attempt)).toString().trim().split(" ");
  if(parent.length!==2||parent[1]!==base)fail("saved-result-attempt-not-on-base");
  if(v2.head!==v2.attempt&&v2.head!==v2.base)fail("saved-result-snapshot-head-mismatch");
  if((await savedGit(root,"rev-parse",`${v2.attempt}^{tree}`)).toString().trim()!==v2.tree)fail("saved-result-snapshot-tree-mismatch");
  // Review I4: the v1 caps (10,000 index and tree entries; a packaged file's size) are applied from `ls-tree -l` before a
  // single blob is read, so an oversized attempt is refused without loading it.
  const files=(await savedGit(root,"ls-tree","-r","-l","-z",v2.attempt)).toString().split("\0").filter(Boolean).map(entry=>{
   const match=/^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)\t/.exec(entry),path=match===null?"":entry.slice(match[0].length);
   if(!match||!safeTaskResultPath(path))fail("saved-result-snapshot-index-mismatch");
   if(Number(match[3])>PACKAGE_FILE_MAX)fail("saved-result-snapshot-too-large");
   return {path,mode:match[1] as "100644"|"100755",oid:match[2]!};
  });
  const directories=new Set<string>();for(const file of files){let p=dirname(file.path);while(p!=="."){directories.add(p);p=dirname(p);}}
  if(files.length>SNAPSHOT_ENTRIES_MAX||files.length+directories.size>SNAPSHOT_ENTRIES_MAX)fail("saved-result-snapshot-too-large");
  const blobs=await savedBlobs(root,[...new Set(files.map(file=>file.oid))]),bytes=new Map(packaged);
  const ref=(oid:string):ArtifactRefV1=>{const b=blobs.get(oid)!,hash=digest(b),value={artifactId:`attempt-blob-${hash}`,hash};bytes.set(value.artifactId,b);return value;};
  const snapshot=legacySnapshotSchema.parse({version:1,head:v2.attempt,bundle:v2.bundle,index:files.map(file=>({...file,stage:0,ref:ref(file.oid)})),
   tree:[...[...directories].sort().map(path=>({path,kind:"directory",mode:0o755})),...files.map(file=>({path:file.path,kind:"file",mode:file.mode==="100755"?0o755:0o644,ref:ref(file.oid)}))],
   deleted:[],missing:[]});
  const actualChangedPaths=(await savedGit(root,"diff","--name-only","-z",base,v2.attempt)).toString().split("\0").filter(Boolean);
  return {snapshot,bytes,actualChangedPaths,bundleRefName:v2.ref};
 }finally{await rm(root,{recursive:true,force:true});}
}
/** `git cat-file --batch` for each oid, in order; a missing or non-blob object refuses the candidate. */
async function savedBlobs(cwd:string,oids:string[]):Promise<Map<string,Buffer>>{
 const env={...process.env};for(const key of Object.keys(env))if(key.startsWith("GIT_"))delete env[key];
 const child=spawn("/usr/bin/git",["--no-replace-objects","cat-file","--batch"],{cwd,env,stdio:["pipe","pipe","ignore"]}),chunks:Buffer[]=[];
 child.stdout.on("data",(chunk:Buffer)=>chunks.push(chunk));child.stdin.on("error",()=>undefined);
 const closed=new Promise<number|null>((resolve,reject)=>{child.on("error",reject);child.on("close",resolve);});
 child.stdin.end(oids.map(oid=>`${oid}\n`).join(""));
 if(await closed!==0)fail("saved-result-snapshot-index-mismatch");
 const out=Buffer.concat(chunks),blobs=new Map<string,Buffer>();let at=0;
 for(const oid of oids){
  const eol=out.indexOf(10,at),header=eol<0?null:/^(\S+) blob (\d+)$/.exec(out.subarray(at,eol).toString());
  if(header===null||header[1]!==oid)fail("saved-result-snapshot-index-mismatch");
  const start=eol+1,end=start+Number(header[2]);if(end>out.length)fail("saved-result-snapshot-index-mismatch");
  blobs.set(oid,Buffer.from(out.subarray(start,end)));at=end+1;
 }
 return blobs;
}
/**
 * The published attempt commit's bindings, verified without the source workspace (Orca deletes it once the source run is
 * settled, while its envelope still names that path). `bindExhaustedCandidate` bundles the attempt ref into evidence, so
 * the sha/tree/parent check and the changed-path diff run against that bundle. Null when the bundle predates the publish
 * (an older candidate): the caller then falls back to the live repository. A bundle that does carry the ref but disagrees
 * is a named refusal, never a fallback.
 */
async function changedPathsFromAttemptBundle(bundle:Buffer,published:{sha:string;tree:string;ref:string},attemptStartHead:string,base:string,strictBase=false):Promise<{paths:string[];index:Buffer}|null>{
 const root=await mkdtemp(join(tmpdir(),"saved-result-attempt-"));await chmod(root,0o700);
 try{
  await savedGit(root,"init","--bare","-q",`--object-format=${published.sha.length===64?'sha256':'sha1'}`);const file=join(root,"attempt.bundle");await writeFile(file,bundle,{mode:0o600});
  await savedGit(root,"bundle","verify",file);
  const heads=(await savedGit(root,"bundle","list-heads",file)).toString().trim().split("\n");
  if(!heads.includes(`${published.sha} ${published.ref}`))return null;
  // A bundle fetch updates FETCH_HEAD only, so name a local ref; the object graph of the whole history comes with it.
  await savedGit(root,"fetch","-q",file,`${published.ref}:refs/saved-result/attempt`);
  if((await savedGit(root,"rev-parse",`${published.sha}^{commit}`)).toString().trim()!==published.sha)fail("saved-result-source-stale");
  if((await savedGit(root,"rev-parse",`${published.sha}^{tree}`)).toString().trim()!==published.tree)fail("saved-result-source-stale");
  if((await savedGit(root,"rev-parse",`${published.sha}^`)).toString().trim()!==attemptStartHead)fail("saved-result-source-stale");
  // The run base is a commit in every real envelope; a symbolic base (a fixture's "HEAD") resolves only in the live
  // workspace, so it falls back to the attempt's own start, which the capsule binds independently.
  const index=await savedGit(root,"ls-tree","-r","-z",published.sha);
  try{return {paths:(await savedGit(root,"diff","--name-only","-z",base,published.sha)).toString().split("\0").filter(Boolean),index};}
  catch{if(strictBase)fail('saved-result-original-base-unavailable');return {paths:(await savedGit(root,"diff","--name-only","-z",attemptStartHead,published.sha)).toString().split("\0").filter(Boolean),index};}
 }catch(error){if(error instanceof Error&&error.message.startsWith("saved-result-"))throw error;return null;}
 finally{await rm(root,{recursive:true,force:true});}
}
function publishedIndex(entries:Buffer,files:z.infer<typeof executionSnapshotSchema>["files"],get:(ref:ArtifactRefV1)=>Buffer):LegacySnapshot["index"]{
 const byPath=new Map(files.map(file=>[file.path,file]));
 return entries.toString().split("\0").filter(Boolean).map(entry=>{
  const match=/^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t/.exec(entry);
  const path=match===null?"":entry.slice(match[0].length);
  if(!match||!safeTaskResultPath(path))fail("saved-result-snapshot-index-mismatch");
  const [,mode,oid]=match,file=byPath.get(path);
  if(!file||((file.mode&0o111)!==0)!==(mode==="100755"))fail("saved-result-snapshot-index-mismatch");
  const bytes=get(file.ref),actual=createHash(oid!.length===64?"sha256":"sha1").update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest("hex");
  if(actual!==oid)fail("saved-result-snapshot-index-mismatch");
  return {path:path!,mode:mode as "100644"|"100755",oid:oid!,stage:0 as const,ref:file.ref};
 });
}
const stopSchema=z.object({executionId:idSchema,generation:positive,isolated:z.literal(true),source:artifactRefSchema}).strict();

const pair=z.object({work:amount,handoff:amount}).strict();
const personSettlementSchema=z.object({method:z.literal("remaining-grant"),commandId:idSchema,principal:z.string().regex(/^user:.+/),at:safe,
 groupId:idSchema,taskId:idSchema,workItemId:idSchema,runId:idSchema,generation:positive,highWater:safe,charged:pair,
 reservationDisposition:z.enum(["committed","released"]),report:artifactRefSchema,stopProof:stopSchema,
 handoffResolution:z.object({requestId:idSchema,previousState:z.literal("settled-unrecoverable"),previousFailureCode:z.literal("usage-unsettled"),checkpointId:idSchema,checkpointHash:hash}).strict().optional()}).strict();
// Orca soft loop settlement (Orca spec 2026-11-06-soft-mode-loop-run-settlement-design.md §3.2, §6 Q3 = (d), Q6): Orca itself books an
// approximate floor under its own principal and its own panel-class row; it is never a person's settlement, so it is a marker of its own.
const approximateSettlementSchema=personSettlementSchema.omit({method:true,principal:true}).extend({method:z.literal("approximate-floor"),principal:z.literal("orca-auto"),
 floorTokens:safe.nullable(),reason:z.string().min(1)}).strict();
// Orca #116 (tester follow-up F §2): a person's or socket agent's explicit `charge-observed-floor` books ccloop's observed floor of a
// finite remainder by the approximate-floor arithmetic, backed by the settler's own `settle-unknown-usage` row. Orca writes it only
// with a known floor (Orca src/control/usageSettlement.ts), so floorTokens is positive; the principal is a person's or an agent's.
const observedSettlementSchema=personSettlementSchema.omit({method:true,principal:true}).extend({method:z.literal("observed-floor"),principal:z.string().regex(/^(user|agent):.+/),
 floorTokens:positive,reason:z.string().min(1)}).strict();
const settlementSchema=z.union([personSettlementSchema,approximateSettlementSchema,observedSettlementSchema]);
// A Web row backs the marker by its principal; a socket row (Orca `orca task settle-usage`, 2026-10-29) by the person token's account it records.
const personReceiptSchema=z.object({principal:z.string(),client:z.string().min(1),personPrincipal:z.string().regex(/^user:.+/).optional(),verb:z.literal("settle-unknown-usage"),commandId:idSchema,
 result:z.object({kind:z.literal("usage-settled"),taskId:idSchema,runId:idSchema,generation:positive,charged:pair,at:safe,method:z.enum(["remaining-grant","observed-floor"])}).strict()}).strict();
// The row Orca's own pass applies in-panel (verb `settle-approximate-usage`, principal `orca-auto`); it never carries a person's account.
const approximateReceiptSchema=z.object({principal:z.literal("orca-auto"),client:z.literal("panel"),verb:z.literal("settle-approximate-usage"),commandId:idSchema,
 result:personReceiptSchema.shape.result.omit({method:true}).extend({method:z.literal("approximate-floor")}).strict()}).strict();
const receiptSchema=z.union([personReceiptSchema,approximateReceiptSchema]);
const phaseProcess=z.object({pid:positive,pgid:positive,startedAt:z.string().min(1),phase:z.string()}).strict();
function validateAccounting(admission:SavedResultAdmission,source:LoopStartEnvelope,ledger:any,readLogical:(ref:ArtifactRefV1)=>Buffer,json:(ref:ArtifactRefV1)=>any,expectedOutcome="failed"):void{
 ledger=usageLedgerSchema.parse(ledger);
 const a=admission.accounting,identity=admission.source;
 const report=json(a.report),candidate=report.candidate,proof=json(a.stopProof);
 if(!candidate||report.terminal?.outcome!==expectedOutcome||report.terminal.sourceDir!==source.work.sourceDir||candidate.terminalOutcome!==expectedOutcome||candidate.usageHighWater!==a.highWater)fail("saved-result-accounting-invalid");
 for(const key of ["runId","groupId","workItemId","taskId","generation","graphVersion","targetVersion"] as const)if(candidate[key]!==identity[key])fail("saved-result-accounting-invalid");
 const stop=stopSchema.parse(candidate.stopProof),originalProof=JSON.parse(readLogical(stop.source).toString());
 if(!same(proof,originalProof)||proof.isolated!==true||proof.ownerLeaseReleased!==true||proof.workerSealed!==true||proof.executionId!==identity.executionId||proof.generation!==identity.generation||stop.executionId!==identity.executionId||stop.generation!==identity.generation)fail("saved-result-process-authority-invalid");
 if(ledger.protocol!==1||ledger.nextSeq!==a.highWater+1||!Array.isArray(ledger.events)||ledger.events.length!==a.highWater)fail("saved-result-usage-unsettled");
 const baseline={work:{tokens:0,activeMs:0,attempts:0,sessions:0},handoff:{tokens:0,activeMs:0,attempts:0,sessions:0}};let unknown=false;
 for(const [index,event] of ledger.events.entries()){
  if(event.eventSeq!==index+1||event.runId!==identity.runId||event.generation!==identity.generation||!["work","handoff"].includes(event.bucket))fail("saved-result-usage-unsettled");
  readLogical(artifactRefSchema.parse(event.source));
  if(event.cumulative===null)unknown=true;
  else{const value=amount.parse(event.cumulative),bucket=event.bucket as "work"|"handoff";
   for(const d of ["tokens","activeMs","attempts","sessions"] as const)if(value[d]<baseline[bucket][d])fail("saved-result-usage-unsettled");baseline[bucket]=value;}
 }
 if(unknown){
  if(a.settlement===null||a.receipt===null)fail("saved-result-usage-unsettled");
  const marker=settlementSchema.parse(json(a.settlement)),receipt=receiptSchema.parse(json(a.receipt));
  for(const key of ["runId","groupId","workItemId","taskId","generation"] as const)if(marker[key]!==identity[key])fail("saved-result-settlement-invalid");
  if(marker.highWater!==a.highWater||!same(marker.report,a.report)||!same(marker.stopProof,stop)||marker.commandId!==receipt.commandId
   ||(marker.method==="approximate-floor"?receipt.verb!=="settle-approximate-usage"||marker.principal!==receipt.principal
    :receipt.verb!=="settle-unknown-usage"||marker.principal!==(receipt.client==="web"?receipt.principal:receipt.personPrincipal
     // Orca commandClient.ts settlingPrincipalFor: a socket agent without a person token settles as itself. Only an observed-floor
     // marker may name an agent (a remaining-grant marker is a user's by its schema), so only it can be backed this way.
     ??(receipt.principal.startsWith("agent:")?receipt.principal:undefined)))
   ||!same(receipt.result,{kind:"usage-settled",taskId:identity.taskId,runId:identity.runId,generation:identity.generation,charged:marker.charged,at:marker.at,method:marker.method})
   ||(marker.reservationDisposition==="released")!==(marker.handoffResolution!==undefined))fail("saved-result-settlement-invalid");
  // Q6: an approximate floor backs recovery only under a finite work ceiling; an unlimited grant stays refused, as for a person.
  // The floor and the baseline count disjoint calls, so the floor itself is the work charge and nothing else is charged.
  if(marker.method==="approximate-floor"||marker.method==="observed-floor"){
   if(source.claim.grant.work.tokens===null)fail("saved-result-settlement-invalid");
   for(const bucket of ["work","handoff"] as const)for(const d of ["tokens","activeMs","attempts","sessions"] as const){
    const charged=marker.charged[bucket][d];
    if(charged!==(bucket==="work"&&d==="tokens"?marker.floorTokens??0:0)||a[bucket][d]!==baseline[bucket][d]+charged)fail("saved-result-settlement-invalid");
   }
  }else for(const bucket of ["work","handoff"] as const)for(const d of ["tokens","activeMs","attempts","sessions"] as const){
   const ceiling=source.claim.grant[bucket][d],charged=marker.charged[bucket][d];
   if(ceiling===null||charged!==Math.max(ceiling-baseline[bucket][d],0)||a[bucket][d]!==baseline[bucket][d]+charged)fail("saved-result-settlement-invalid");
  }
 }else if(a.settlement!==null||a.receipt!==null||!same(a.work,baseline.work)||!same(a.handoff,baseline.handoff))fail("saved-result-accounting-invalid");
}
// repository: where a v2 archive's range bundle is verified (it must hold the base); read through alternates, never written.
type SourceExpectation={runId:string;attempt:number;envelopeHash:string;contractHash:string;snapshotHash?:string;repository:string};
type SourceBytes={manifest:Pick<SavedResultPackage,"authorityKind"|"source">;get:(ref:ArtifactRefV1)=>Buffer;json:(ref:ArtifactRefV1)=>any;bytes:Map<string,Buffer>};
async function validateSavedSource(loaded:SourceBytes,expected:SourceExpectation){
 const {manifest,get,json,bytes}=loaded;
 if(manifest.authorityKind==='execution-without-final-v1'){
  const capsule=ompWithoutFinalCompletionSchema.parse(json(manifest.source));
  if(capsule.identity.runId!==expected.runId||capsule.identity.envelopeHash!==expected.envelopeHash||capsule.attempt!==expected.attempt
   ||(expected.snapshotHash!==undefined&&capsule.snapshot.hash!==expected.snapshotHash)||capsule.stop.executionId!==capsule.identity.executionId||capsule.stop.generation!==capsule.identity.generation)fail('saved-result-source-stale');
  const snapshot=executionSnapshotSchema.parse(json(capsule.snapshot));
  if(snapshot.head!==capsule.attemptStartHead||capsule.published.base!==capsule.attemptStartHead)fail('saved-result-source-stale');
  const {usageObservations:rawObservations,...artifacts}=capsule.artifacts,usageObservations=rawObservations??[];
  for(const ref of [capsule.verifier.proof,...Object.values(artifacts).filter((r):r is ArtifactRefV1=>artifactRefSchema.safeParse(r).success),...usageObservations.map(a=>a.copy),snapshot.index,snapshot.bundle,snapshot.status,...snapshot.files.map(f=>f.ref)])get(ref);
  const ledger=json(capsule.artifacts.usageLedger);
  if(!Array.isArray(ledger.events)||ledger.events.length!==usageObservations.length||usageObservations.some((a,i)=>!same(a.source,ledger.events[i].source)||a.source.artifactId!==`evidence-${a.source.hash}`||a.source.hash!==a.copy.hash))fail('saved-result-source-hash-mismatch');
  const source=startEnvelopeSchema.parse(json(capsule.artifacts.envelope)) as LoopStartEnvelope;
  if(source.work.kind!=='loop'||source.mode!==undefined||source.claim.runId!==expected.runId||source.contractHash!==expected.contractHash||canonicalHash(source)!==expected.envelopeHash
   ||source.work.additionalRepos!==undefined||source.work.contract.context.additionalRepos!==undefined||source.work.contract.context.setupCommands!==undefined
   ||source.work.contract.verification.commandChecksDecideGoal!==true||source.work.contract.verification.verifierType!=='command'||!source.work.contract.verification.requiredChecks.length)fail('saved-result-decisive-checks-unavailable');
  if(source.work.contract.context.relevantDocs.some(path=>!safeTaskResultPath(path)))fail('saved-result-protected-input-unavailable');
  const runtime=loopContractSchema.parse(json(capsule.artifacts.runtimeContract));boundSavedResultRuntime(source.work.contract,runtime);
  if(runtime.verification.commandChecksDecideGoal!==true)fail('saved-result-decisive-checks-unavailable');
  const config=parseMaterializedAgentConfig(json(capsule.artifacts.config));
  if(config.kind!=='omp'||agentConfigHash(config)!==source.claim.configHash||capsule.executor.configHash!==source.claim.configHash)fail('saved-result-config-mismatch');
  const final=get(capsule.artifacts.final).toString(),normalized=normalizeExecutionFinal(final,capsule.decoder);
  if(normalized.status!=='unavailable'||normalized.reason!==capsule.normalization.reason||!same(normalized.diagnostic,capsule.normalization.diagnostic))fail('saved-result-normalizer-provenance-unavailable');
  const outcome=json(capsule.artifacts.outcome),proc=json(capsule.artifacts.process);
  if(outcome.reason!=='completed'||outcome.code!==0||outcome.signal!==null||outcome.stdoutTruncated!==false||outcome.transcriptTruncatedAt!==null||outcome.transcriptError!==undefined
   ||outcome.neverStarted!==false||outcome.executable!==config.installation.command[0]||proc.phase!=='execute')fail('saved-result-process-incomplete');
  const call=join(source.work.sourceDir,'run','omp',String(capsule.attempt),'execute');
  const args=outcome.args;
  if(!Array.isArray(args)||!args.includes('--tools')||args[args.indexOf('--tools')+1]!==ompPhaseTools('execute').join(',')||args[args.indexOf('--model')+1]!==config.selection.model
   ||args[args.indexOf('--cwd')+1]!==join(source.work.sourceDir,'run','worktrees',`attempt-${capsule.attempt}`)
   ||(typeof args[args.indexOf('--system-prompt')+1]!=='string'||!args[args.indexOf('--system-prompt')+1].startsWith(`${call}/call-`)||!args[args.indexOf('--system-prompt')+1].endsWith('/system-prompt.md')))fail('saved-result-config-mismatch');
  const events=get(capsule.artifacts.events).toString();
  const stream=foldText(events,new OmpStream({phase:'execute',selector:config.selection.model,decoder:capsule.decoder,...(runtime.executionPolicy.toolRules===undefined?{}:{toolRules:{rules:runtime.executionPolicy.toolRules,requiredChecks:runtime.verification.requiredChecks}})}));
  if(stream.toolRule?.value()!==null&&stream.toolRule!==null)fail('saved-result-tool-rule-violated');
  let refused:any;try{stream.phase!.value();fail('saved-result-normalizer-provenance-unavailable');}catch(error){refused=error;}
  if(refused.message!=='omp-result-invalid'||refused.formatNormalization?.reason!==capsule.normalization.reason||!same(refused.formatNormalization?.diagnostic,capsule.normalization.diagnostic)||refused.observedTokens!==capsule.usage.tokenUsage)fail('saved-result-original-evidence-mismatch');
  const messages=events.trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.type==='message_end'&&row.message?.role==='assistant');
  if(messages.at(-1)?.message?.content?.filter((block:any)=>block.type==='text').map((block:any)=>block.text).join('')!==final)fail('saved-result-original-evidence-mismatch');
  const fromBundle=await changedPathsFromAttemptBundle(get(snapshot.bundle),capsule.published,capsule.attemptStartHead,source.work.base,true);
  if(fromBundle===null)fail('saved-result-source-stale');
  const planDoc=json(capsule.artifacts.plan),{tokenUsage:_pt,usageEvidence:_pu,modelUsage:_pm,...plan}=planDoc;
  const index=publishedIndex(fromBundle.index,snapshot.files,get);
  if(index.length!==snapshot.files.length||snapshot.files.some(file=>!index.some(entry=>entry.path===file.path))
   ||snapshot.directories.some(dir=>!index.some(entry=>entry.path.startsWith(`${dir.path}/`))))fail('saved-result-unpublished-snapshot-entry');
  const legacySnapshot:LegacySnapshot={version:1,head:capsule.published.sha,bundle:snapshot.bundle,index,
   tree:[...snapshot.directories.map(d=>({path:d.path,kind:'directory' as const,mode:d.mode})),...snapshot.files.map(f=>({path:f.path,kind:'file' as const,mode:f.mode,ref:f.ref}))],deleted:[],missing:[]};
  return {verificationOnly:true,source,identity:capsule.identity,plan:plan as AttemptPlan,snapshot:legacySnapshot,bytes,originalBase:source.work.base,ledger,
   logical:(ref:ArtifactRefV1)=>{const alias=usageObservations.find(a=>same(a.source,ref));const b=bytes.get(alias?.copy.artifactId??ref.artifactId);if(!b||digest(b)!==ref.hash)fail('saved-result-source-hash-mismatch');return b;},
   registered:[],rawExecutionTokens:capsule.usage.tokenUsage,snapshotHash:capsule.snapshot.hash,actualChangedPaths:fromBundle.paths,bundleRefName:capsule.published.ref};
 }
 if(manifest.authorityKind==="execution-complete-before-verification-v1"){
  // A successful execute the post-execute budget gate stopped before verification. Its first stage is bound to the
  // published attempt tree and its second to the controller's own sealed stop proof; neither alone is authority.
  const capsule=exhaustedCompletionSchema.parse(json(manifest.source));
  if(capsule.stop.executionId!==capsule.identity.executionId||capsule.stop.generation!==capsule.identity.generation)fail("saved-result-source-stale");
  if(capsule.identity.runId!==expected.runId||capsule.identity.envelopeHash!==expected.envelopeHash||capsule.attempt!==expected.attempt||(expected.snapshotHash!==undefined&&capsule.snapshot.hash!==expected.snapshotHash))fail("saved-result-source-stale");
  const snapshot=executionSnapshotSchema.parse(json(capsule.snapshot));
  const {usageObservations:rawObservations,...artifacts}=capsule.artifacts;
  const usageObservations=rawObservations??[];
  for(const ref of [capsule.verifier.proof,...Object.values(artifacts).filter((r):r is ArtifactRefV1=>artifactRefSchema.safeParse(r).success),...usageObservations.map(a=>a.copy),snapshot.index,snapshot.bundle,snapshot.status,...snapshot.files.map(f=>f.ref)])get(ref);
  const ledger=json(capsule.artifacts.usageLedger);
  if(!Array.isArray(ledger.events)||ledger.events.length!==usageObservations.length||usageObservations.some((a,i)=>!same(a.source,ledger.events[i].source)||a.source.artifactId!==`evidence-${a.source.hash}`||a.source.hash!==a.copy.hash))fail("saved-result-source-hash-mismatch");
  const source=startEnvelopeSchema.parse(json(capsule.artifacts.envelope)) as LoopStartEnvelope;
  if(source.work.kind!=="loop"||source.mode!==undefined||source.claim.runId!==expected.runId||source.contractHash!==expected.contractHash||canonicalHash(source)!==expected.envelopeHash)fail("saved-result-source-stale");
  if(source.work.contract.context.relevantDocs.some(path=>!safeTaskResultPath(path)))fail("saved-result-protected-input-unavailable");
  boundSavedResultRuntime(source.work.contract,loopContractSchema.parse(json(capsule.artifacts.runtimeContract)));
  const config=parseMaterializedAgentConfig(json(capsule.artifacts.config));
  if(config.kind!==capsule.executor.kind||agentConfigHash(config)!==source.claim.configHash)fail("saved-result-config-mismatch");
  const normalized=(config.kind==="codex"?normalizeCodexExecutionFinal:normalizeExecutionFinal)(get(capsule.artifacts.final).toString(),capsule.decoder);
  if(normalized.status!=="available")fail(normalized.reason);
  if(canonicalHash(normalized.execution)!==capsule.normalizedExecutionHash)fail("saved-result-normalization-hash-mismatch");
  const repo=source.work.contract.context.repoPath;
  // Bundle first: it survives Orca deleting the source workspace. An older candidate's bundle predates the publish, so a
  // null answer falls back to the live repository exactly as before; a bundle that carries the ref but disagrees refuses.
  const fromBundle=await changedPathsFromAttemptBundle(get(snapshot.bundle),capsule.published,capsule.attemptStartHead,source.work.base);
  const planDoc=JSON.parse(get(capsule.artifacts.plan).toString()) as Record<string,unknown>;
  const {tokenUsage:_pt,usageEvidence:_pu,modelUsage:_pm,...plan}=planDoc;
  let actualChangedPaths:string[],publishedTree:Buffer;
  if(fromBundle!==null){actualChangedPaths=fromBundle.paths;publishedTree=fromBundle.index;}
  else{
   if(await savedGit(repo,"rev-parse",capsule.published.ref).then(b=>b.toString().trim())!==capsule.published.sha)fail("saved-result-source-stale");
   if(await savedGit(repo,"rev-parse",`${capsule.published.sha}^{tree}`).then(b=>b.toString().trim())!==capsule.published.tree)fail("saved-result-source-stale");
   if(await savedGit(repo,"rev-parse",`${capsule.published.sha}^`).then(b=>b.toString().trim())!==capsule.attemptStartHead)fail("saved-result-source-stale");
   actualChangedPaths=(await savedGit(repo,"diff","--name-only",source.work.base,capsule.published.sha)).toString().split("\n").filter(Boolean);
   publishedTree=await savedGit(repo,"ls-tree","-r","-z",capsule.published.sha);
  }
  const legacySnapshot:LegacySnapshot={version:1,head:capsule.published.sha,bundle:snapshot.bundle,index:publishedIndex(publishedTree,snapshot.files,get),
    tree:[...snapshot.directories.map(d=>({path:d.path,kind:"directory" as const,mode:d.mode})),...snapshot.files.map(f=>({path:f.path,kind:"file" as const,mode:f.mode,ref:f.ref}))],
    deleted:[],missing:[]};
  return {verificationOnly:false,source,identity:capsule.identity,plan:plan as AttemptPlan,execution:normalized.execution,snapshot:legacySnapshot,bytes,originalBase:source.work.base,ledger,
    logical:(ref:ArtifactRefV1)=>{const b=bytes.get(ref.artifactId);if(!b||digest(b)!==ref.hash)fail("saved-result-source-hash-mismatch");return b;},
    registered:[],rawExecutionTokens:capsule.usage.tokenUsage,snapshotHash:capsule.snapshot.hash,actualChangedPaths,bundleRefName:capsule.published.ref};
 }
 if(manifest.authorityKind==="execution-format-failure-v1"){
  const capsule=executionFormatFailureSchema.parse(json(manifest.source));
  if(capsule.identity.runId!==expected.runId||capsule.identity.envelopeHash!==expected.envelopeHash||capsule.attempt!==expected.attempt||(expected.snapshotHash!==undefined&&capsule.snapshot.hash!==expected.snapshotHash))fail("saved-result-source-stale");
  const snapshot=executionSnapshotSchema.parse(json(capsule.snapshot));
  const {usageObservations,...artifacts}=capsule.artifacts;
  for(const ref of [capsule.verifier.proof,...Object.values(artifacts),...usageObservations.map(a=>a.copy),snapshot.index,snapshot.bundle,snapshot.status,...snapshot.files.map(f=>f.ref)])get(ref);
  const ledger=json(capsule.artifacts.usageLedger);
  if(ledger.events.length!==usageObservations.length||usageObservations.some((a,i)=>!same(a.source,ledger.events[i].source)||a.source.artifactId!==`evidence-${a.source.hash}`||a.source.hash!==a.copy.hash))fail("saved-result-source-hash-mismatch");
  const normalized=normalizeExecutionFinal(get(capsule.artifacts.final).toString(),capsule.decoder);
  if(normalized.status!=="available")fail(normalized.reason);
  // This producer recorded failure under this very decoder. Reinterpreting it as success is contradictory evidence.
  fail("saved-result-normalizer-provenance-unavailable");
 }
 const archive=archiveSchema.parse(json(manifest.source));
 if(archive.runId!==expected.runId||(expected.snapshotHash!==undefined&&archive.snapshot.hash!==expected.snapshotHash))fail("saved-result-source-stale");
 const logs=new Map<string,Buffer>(),seenPaths=new Set<string>();
 for(const entry of archive.logs){if(seenPaths.has(entry.path))fail("saved-result-archive-invalid");seenPaths.add(entry.path);if(entry.kind==="file")logs.set(entry.path,get(entry.ref));}
 const log=(path:string)=>logs.get(path)??fail("saved-result-original-evidence-unavailable");
 const obj=(path:string)=>JSON.parse(log(path).toString());
 const logical=(ref:ArtifactRefV1)=>{if(ref.artifactId!==`evidence-${ref.hash}`)fail("saved-result-source-hash-mismatch");const b=log(`control/evidence/${ref.artifactId}.bin`);if(digest(b)!==ref.hash)fail("saved-result-source-hash-mismatch");return b;};
 const source=startEnvelopeSchema.parse(obj("control/envelope.json")) as LoopStartEnvelope;
 if(source.work.kind!=="loop"||source.mode!==undefined||source.claim.runId!==archive.runId||source.contractHash!==expected.contractHash||canonicalHash(source)!==expected.envelopeHash)fail("saved-result-source-stale");
 if(source.work.contract.context.relevantDocs.some(path=>!safeTaskResultPath(path)))fail("saved-result-protected-input-unavailable");
 boundSavedResultRuntime(source.work.contract,loopContractSchema.parse(obj("run/loop-contract.json")));
 const accepted=obj("control/accepted.json"),state=obj("run/loop-state.json"),owner=obj("run/owner-record.json"),attempt=expected.attempt;
 if(owner.runId!==source.work.contract.objective.taskId||owner.ownerStatus!=="current"||owner.supersededByEpoch!==null||!String(owner.currentProcessInstanceId).startsWith(`pid:${accepted.worker?.pid}:`))fail("saved-result-owner-invalid");
 if(accepted.launch!=="sealed"||!accepted.worker||!idSchema.safeParse(accepted.executionId).success||accepted.envelopeHash!==expected.envelopeHash||accepted.configHash!==source.claim.configHash||accepted.generation!==source.claim.generation||owner.leaseAffirmedAt!==null||state.status!=="failed"||state.currentAttempt!==attempt||state.attemptsUsed!==attempt)fail("saved-result-source-stale");
 const config=parseMaterializedAgentConfig(obj("control/config.json"));
 if(config.kind!=="codex")fail("saved-result-provider-original-evidence-unsupported");
 if(agentConfigHash(config)!==source.claim.configHash)fail("saved-result-config-mismatch");
 const events=log("run/events.jsonl").toString().trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
 if(events.some(e=>["attempt_commit_publish_failed","workspace_cleanup_failed","execution_finished","verification_rejected"].includes(e.type)))fail("saved-result-legacy-publication-unproven");
 const executeCalls=archive.logs.filter(e=>e.kind==="directory"&&new RegExp(`^run/codex/${attempt}/execute/call-[^/]+$`).test(e.path));
 const planCalls=archive.logs.filter(e=>e.kind==="directory"&&new RegExp(`^run/codex/${attempt}/plan/call-[^/]+$`).test(e.path));
 if(executeCalls.length!==1||planCalls.length!==1)fail("saved-result-execute-call-ambiguous");
 if(archive.logs.some(e=>e.path.startsWith(`run/codex/${attempt}/verify`)||e.path===`run/attempts/${attempt}/verify.json`))fail("saved-result-verification-already-entered");
 const registered=z.array(phaseProcess.extend({registeredAt:z.string()}).strict()).parse(obj("control/processes.json"));
 const validateCall=(call:string,phase:"plan"|"execute")=>{
  const outcome=obj(`${call}/outcome.json`),process=phaseProcess.parse(obj(`${call}/process.json`));
  if(outcome.reason!=="completed"||outcome.code!==0||outcome.signal!==null||outcome.ioError!==undefined||outcome.stdoutTruncated!==false||outcome.stderrTruncated!==false||outcome.finalTruncated!==false)fail("saved-result-process-incomplete");
  if(process.phase!==phase||!registered.some(p=>p.pid===process.pid&&p.pgid===process.pgid&&p.startedAt===process.startedAt&&p.phase===phase))fail("saved-result-process-authority-invalid");
  // Compare only immutable original path strings. Never resolve or read the historical live paths.
  const evidenceDir=join(source.work.sourceDir,call),worktree=join(source.work.sourceDir,"run/worktrees",`attempt-${attempt}`);
  // The handoff --add-dir the source envelope named (work.handoff), by the runtime's own builder; none without one.
  const expectedArgs=[...config.installation.command.slice(1),"exec","--json","--ephemeral","--color","never","--model",config.selection.model,
   "--sandbox",phase==="execute"?config.installation.sandbox:"read-only","-C",worktree,...codexHandoffArgs(phase,source.work.handoff),"--output-schema",join(evidenceDir,"schema.json"),"-o",join(evidenceDir,"final.json"),"-"];
  const rules=source.work.contract.executionPolicy.toolRules;
  const sandbox=config.installation.sandbox;
  if(sandbox!=="read-only"&&sandbox!=="workspace-write")fail("saved-result-config-mismatch");
  const enforced=codexToolRuleArgs(rules,phase,sandbox,{kind:"absent"});
  const variants=rules?.network===true&&phase==="execute"&&enforced.length>0?[[],enforced]:[enforced];
  // Archived v1 argv keep --ephemeral; v2 requires the private phase isolation and omits only that flag.
  const currentArgs=[...expectedArgs];currentArgs.splice(config.installation.command.length+1,1);
  if(outcome.executable!==config.installation.command[0]||
   !(savedPhaseArgsMatch(outcome,expectedArgs,variants)||savedPhaseArgsMatch(outcome,currentArgs,variants,false))||outcome.evidenceDir!==evidenceDir)fail("saved-result-config-mismatch");
 };
 const execute=executeCalls[0]!.path,planCall=planCalls[0]!.path;validateCall(execute,"execute");validateCall(planCall,"plan");
 const executeSchema=obj(`${execute}/schema.json`),envelope=(result:unknown)=>({type:"object",properties:{result},required:["result"],additionalProperties:false});
 if((!same(executeSchema,envelope(archivedExecuteWireJsonSchema()))&&!same(executeSchema,envelope(phaseJsonSchema("execute"))))||!same(obj(`${planCall}/schema.json`),phaseJsonSchema("plan")))fail("saved-result-schema-mismatch");
 if(!log(`${execute}/decode-error.txt`).length)fail("saved-result-original-evidence-unavailable");
 const final=log(`${execute}/final.json`).toString(),rawEvents=log(`${execute}/events.jsonl`).toString();
 const rawExecutionTokens=rawExecutionTokensOf(rawEvents);
 // An archive names no decoder: only runs from before capsules were written have this shape.
 const normalized=normalizeExecutionFinal(final,"strict-execution-v1");if(normalized.status!=="available")fail(normalized.reason);
 const plan=decodeCodexResult("plan",log(`${planCall}/events.jsonl`).toString(),log(`${planCall}/final.json`).toString());
 const ledger=obj("control/usage.json");
 const proofs=[...logs.entries()].filter(([path])=>path.startsWith("control/evidence/")).flatMap(([,b])=>{try{return [JSON.parse(b.toString())];}catch{return [];}});
 const proof=proofs.find(p=>p.executionId===accepted.executionId&&p.generation===source.claim.generation&&p.ownerLeaseReleased===true&&p.workerSealed===true&&p.isolated===true);
 if(!proof)fail("saved-result-process-authority-invalid");
 if(!Array.isArray(proof.registered)||!registered.every(p=>proof.registered.some((q:any)=>q.pid===p.pid&&q.pgid===p.pgid&&q.startedAt===p.startedAt&&q.phase===p.phase)))fail("saved-result-process-authority-invalid");
 if(!oid.safeParse(source.work.base).success)fail("saved-result-original-base-unavailable");
 const candidate:{snapshot:LegacySnapshot;bytes:Map<string,Buffer>;actualChangedPaths:string[];bundleRefName?:string}=manifest.authorityKind==="legacy-published-candidate-v2"?await validateSnapshotV2(json(archive.snapshot),get,bytes,source.claim.runId,source.work.base,expected.repository)
  :await (async()=>{const snapshot=legacySnapshotSchema.parse(json(archive.snapshot));return {snapshot,bytes,actualChangedPaths:await validateSnapshot(snapshot,get,source.claim.runId,attempt,source.work.base)};})();
 const {snapshot,actualChangedPaths}=candidate;
 idSchema.parse(source.claim.taskId);
 const {groupId,workItemId,taskId,runId,generation,graphVersion,targetVersion}=source.claim;
 const identity={groupId,workItemId,taskId,runId,generation,graphVersion,targetVersion,executionId:accepted.executionId,envelopeHash:accepted.envelopeHash};
 return {verificationOnly:false,source,identity,plan,execution:normalized.execution,snapshot,bytes:candidate.bytes,originalBase:source.work.base,ledger,logical,registered,
  rawExecutionTokens,snapshotHash:archive.snapshot.hash,actualChangedPaths,bundleRefName:candidate.bundleRefName};
}
/** Execution requires both strict source eligibility and the independently fenced controller admission. */
export async function loadSavedResultRecovery(input:LoopStartEnvelope,requireFence=true):Promise<LoadedSavedResult>{
 const loaded=await loadPackage(input,requireFence),{admission}=loaded,r=input.savedResultRecovery!;
 const original=await validateSavedSource(loaded,{runId:admission.source.runId,attempt:r.recoveryOf.sourceAttempt,envelopeHash:admission.source.envelopeHash,contractHash:admission.contractHash,snapshotHash:r.recoveryOf.snapshotHash,repository:input.work.contract.context.repoPath});
 if(!same(original.identity,admission.source)||!same(semantic(original.source.work.contract),semantic(input.work.contract)))fail("saved-result-source-stale");
 if(original.verificationOnly){if(!('kind' in r.recoveryOf)||r.recoveryOf.kind!=='verification-only-v1'||original.source.work.contract.verification.commandChecksDecideGoal!==true)fail('saved-result-source-stale');}
 else if(!('normalizedExecutionHash' in r.recoveryOf)||canonicalHash(original.execution)!==r.recoveryOf.normalizedExecutionHash)fail("saved-result-normalization-hash-mismatch");
 validateAccounting(admission,original.source,original.ledger,original.logical,loaded.json,loaded.manifest.authorityKind==="execution-complete-before-verification-v1"?"exhausted":"failed");
 // A missing raw usage number is accepted only with the separate, verified orca-auto approximate receipt (or, Orca #116, an explicit observed-floor one).
 if(original.rawExecutionTokens===null&&(admission.accounting.settlement===null||!["approximate-floor","observed-floor"].includes(settlementSchema.parse(loaded.json(admission.accounting.settlement)).method)))fail("saved-result-usage-unsettled");
 const inherited=original.source.tokenPolicy?.inheritedUsage??{tokens:0,activeMs:0,attempts:0,sessions:0};
 const baseInherited=addWork(inherited,admission.accounting.work);
 const expectedInherited=await validateInterruptedPredecessor(input,loaded,baseInherited);
 validateRecoveryFunding(input,admission,loaded.json,expectedInherited);
 if(requireFence)await assertSavedResultFence(input,admission);
 return {...original,input,admission,manifest:loaded.manifest};
}
// Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.7, §19.2 P6): a saved result holds one repository; ineligible by name.
const MULTI_REPO_INELIGIBLE={status:"unavailable" as const,reason:"control-multi-repo-recovery-unsupported"};
// Task setup commands (spec 2026-11-04-task-setup-and-check-retry-design §4.5): recovery would re-run checks without setup.
const SETUP_INELIGIBLE={status:"unavailable" as const,reason:"control-setup-recovery-unsupported"};
export async function readSavedResultEligibility(input:LoopStartEnvelope):Promise<SavedResultEligibility>{
 if(input.work.additionalRepos!==undefined)return MULTI_REPO_INELIGIBLE;
 if(input.work.contract.context.setupCommands!==undefined)return SETUP_INELIGIBLE;
 try{const value=await loadSavedResultRecovery(input);if(value.verificationOnly)return {status:'eligible',authorityKind:'execution-without-final-v1',verificationOnly:true};
  const normalizedExecutionHash=value.admission.recoveryOf.normalizedExecutionHash;
  if(normalizedExecutionHash===undefined)fail('saved-result-source-stale');
  return {status:'eligible',authorityKind:value.manifest.authorityKind,normalizedExecutionHash};}
 catch(error){return {status:"unavailable",reason:error instanceof Error&&(error.message.startsWith("saved-result-")||["execution-format-invalid","execution-format-ambiguous-or-hidden"].includes(error.message))?error.message:"saved-result-evidence-invalid"};}
}
export async function materializeSavedResult(repo:string,runDir:string,attempt:number,loaded:LoadedSavedResult):Promise<{worktreePath:string}>{
 const {snapshot,bytes}=loaded,bundle=join(runDir,"saved-result.bundle");await writeFile(bundle,bytes.get(snapshot.bundle.artifactId)!,{mode:0o600});
 await savedGit(repo,"fetch","-q",bundle,loaded.bundleRefName??`refs/ccloop/${loaded.source.claim.runId}/attempts/${loaded.admission.recoveryOf.sourceAttempt}`);
 const existing=join(runDir,"worktrees",`attempt-${attempt}`);
 try{await lstat(existing);await savedGit(repo,"worktree","remove","--force",existing);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
 const result=await createAttemptWorkspace(repo,runDir,attempt,snapshot.head);
 const tree=result.worktreePath;await chmod(tree,0o700);
 for(const name of await readdir(tree))if(name!==".git")await rm(join(tree,name),{recursive:true,force:true});
 for(const entry of snapshot.tree.filter(e=>e.kind==="directory").sort((a,b)=>a.path.length-b.path.length))await mkdir(join(tree,entry.path),{recursive:true,mode:0o700});
 for(const entry of snapshot.tree)if(entry.kind==="file"){await writeFile(join(tree,entry.path),bytes.get(entry.ref.artifactId)!,{mode:0o600});await chmod(join(tree,entry.path),entry.mode);}
 for(const entry of snapshot.tree.filter(e=>e.kind==="directory").reverse())await chmod(join(tree,entry.path),entry.mode);
 await savedGit(tree,"read-tree",snapshot.head);return result;
}

export const savedResultSourcePackageSchema=savedResultPackageSchema.omit({admission:true}).extend({schema:z.literal("ccloop-saved-result-source-package-v1")}).strict();
export interface SavedResultSourceInput {source:LoopStartEnvelope;sourceAttempt:number;packagePath:string;packageHash:string}
export async function readSavedResultSourceEligibility(input:SavedResultSourceInput){
 if(input.source.work.additionalRepos!==undefined)return MULTI_REPO_INELIGIBLE;
 if(input.source.work.contract.context.setupCommands!==undefined)return SETUP_INELIGIBLE;
 try{
  positive.parse(input.sourceAttempt);hash.parse(input.packageHash);
  const raw=await privateBytes(input.packagePath,"package.json");if(digest(raw)!==input.packageHash)fail("saved-result-package-hash-mismatch");
  const manifest=savedResultSourcePackageSchema.parse(JSON.parse(raw.toString())),bytes=new Map<string,Buffer>(),files=new Set(["package.json"]);
  for(const e of manifest.artifacts){if(files.has(e.file)||bytes.has(e.ref.artifactId))fail("saved-result-package-duplicate");files.add(e.file);const value=await privateBytes(input.packagePath,e.file);if(digest(value)!==e.ref.hash)fail("saved-result-source-hash-mismatch");bytes.set(e.ref.artifactId,value);}
  if((await readdir(input.packagePath)).some(name=>!files.has(name)))fail("saved-result-package-unmanifested");
  const get=(ref:ArtifactRefV1)=>{const b=bytes.get(ref.artifactId);if(!b||digest(b)!==ref.hash)fail("saved-result-source-hash-mismatch");return b;};
  const original=await validateSavedSource({manifest,bytes,get,json:ref=>JSON.parse(get(ref).toString())},{runId:input.source.claim.runId,attempt:input.sourceAttempt,envelopeHash:canonicalHash(input.source),contractHash:input.source.contractHash,
   // No recovery run exists yet, and the source's own repoPath (Orca's C1) is gone once it settled: its target holds the base.
   repository:input.source.work.targetRepo});
  return {status:"eligible" as const,authorityKind:manifest.authorityKind,sourceIdentity:original.identity,rawExecutionTokens:original.rawExecutionTokens,
   recoveryOf:original.verificationOnly?{sourceRunId:original.source.claim.runId,sourceAttempt:input.sourceAttempt,capsuleHash:manifest.source.hash,snapshotHash:original.snapshotHash,kind:'verification-only-v1' as const}
    :{sourceRunId:original.source.claim.runId,sourceAttempt:input.sourceAttempt,capsuleHash:manifest.source.hash,snapshotHash:original.snapshotHash,normalizedExecutionHash:canonicalHash(original.execution)},
   ...(original.verificationOnly?{verificationOnly:true as const}:{}),
   limitation:"published-candidate-only; current membership and settled accounting require controller admission"};
 }catch(error){return {status:"unavailable" as const,reason:error instanceof Error&&(error.message.startsWith("saved-result-")||["execution-format-invalid","execution-format-ambiguous-or-hidden"].includes(error.message))?error.message:"saved-result-evidence-invalid"};}
}

/** Controller publishes this closure only after the interrupted predecessor is reaped and accounting is settled. */
export const interruptedSavedResultSchema=z.object({schema:z.literal("ccloop-saved-result-interrupted-v1"),
 envelope:artifactRefSchema,accepted:artifactRefSchema,package:artifactRefSchema,admission:artifactRefSchema,state:artifactRefSchema,lifecycle:artifactRefSchema,usage:artifactRefSchema,
 accounting:savedResultAdmissionSchema.shape.accounting,artifacts:z.array(artifactRefSchema)}).strict();
async function validateInterruptedPredecessor(input:LoopStartEnvelope,loaded:Awaited<ReturnType<typeof loadPackage>>,baseInherited:z.infer<typeof amount>,depth=0):Promise<z.infer<typeof amount>>{
 if(depth>100)fail("saved-result-lineage-too-large");
 const predecessor=loaded.admission.predecessor;if(!predecessor)return baseInherited;
 const record=interruptedSavedResultSchema.parse(loaded.json(predecessor.record));
 const json=(ref:ArtifactRefV1)=>{if(!record.artifacts.some(r=>same(r,ref)))fail("saved-result-predecessor-invalid");return loaded.json(ref);};
 const prior=startEnvelopeSchema.parse(json(record.envelope)) as LoopStartEnvelope,accepted=json(record.accepted),state=json(record.state);
 if(prior.mode!=="verify-saved-result"||prior.claim.runId!==predecessor.runId||prior.contractHash!==input.contractHash||!same(prior.savedResultRecovery?.recoveryOf,input.savedResultRecovery!.recoveryOf)
  ||!same(semantic(prior.work.contract),semantic(input.work.contract))||accepted.envelopeHash!==canonicalHash(prior)||accepted.configHash!==prior.claim.configHash||accepted.generation!==prior.claim.generation
  ||accepted.launch!=="sealed"||state.status!=="blocked_waiting_human"||!["saved-result-verification-interrupted","saved-result-before-entry-interrupted"].includes(state.stopReason)||!state.savedResult
  ||state.savedResult.mode!=="verify-saved-result"||state.savedResult.packageHash!==prior.savedResultRecovery?.packageHash||!same(state.savedResult.recoveryOf,input.savedResultRecovery!.recoveryOf))fail("saved-result-predecessor-invalid");
 const life=json(record.lifecycle);
 if(life.schema!=="ccloop-saved-result-lifecycle-v1"||life.packageHash!==prior.savedResultRecovery!.packageHash)fail("saved-result-predecessor-invalid");
 if(state.stopReason==="saved-result-before-entry-interrupted"){
  const ledger=json(record.usage),proof=json(record.accounting.stopProof);
  if(life.stage!=="prepared"||!state.savedResult.prepared||!same(life.prepared,state.savedResult.prepared)||state.savedResult.entry!==undefined||!Array.isArray(proof.registered)||proof.registered.length!==0
    ||ledger.events.filter((e:any)=>e.bucket==="work").length!==1)fail("saved-result-predecessor-invalid");
  const event=ledger.events.find((e:any)=>e.bucket==="work"),observed=json(event.source);
  if(observed.kind!=="saved-result-attempt-entry-v1"||observed.providerEntered!==false||observed.runId!==prior.claim.runId||observed.generation!==prior.claim.generation||observed.attempt!==1
    ||!same(event.cumulative,{tokens:0,activeMs:0,attempts:1,sessions:1})||!same(record.accounting.work,event.cumulative))fail("saved-result-predecessor-invalid");
 }else if(life.stage!=="entered"||!state.savedResult.entry||!same(life.entry,state.savedResult.entry))fail("saved-result-predecessor-invalid");
 for(const k of ["groupId","workItemId","taskId","graphVersion","targetVersion"] as const)if(prior.claim[k]!==input.claim[k])fail("saved-result-predecessor-invalid");
 const {groupId,workItemId,taskId,runId,generation,graphVersion,targetVersion}=prior.claim;
 const accountingAdmission={...loaded.admission,source:{groupId,workItemId,taskId:taskId!,runId,generation,graphVersion,targetVersion,executionId:accepted.executionId,envelopeHash:accepted.envelopeHash},accounting:record.accounting};
 validateAccounting(accountingAdmission,prior,json(record.usage),ref=>{json(ref);return loaded.get(ref);},json,state.status);
 const priorPackage=savedResultPackageSchema.parse(json(record.package)),priorAdmission=savedResultAdmissionSchema.parse(json(record.admission));
 if(!same(priorPackage.source,loaded.manifest.source)||priorPackage.authorityKind!==loaded.manifest.authorityKind||record.package.hash!==prior.savedResultRecovery!.packageHash||record.admission.hash!==prior.savedResultRecovery!.admissionHash||!same(priorPackage.admission,record.admission)
  ||!same(priorAdmission.source,loaded.admission.source)||!same(priorAdmission.recoveryOf,input.savedResultRecovery!.recoveryOf)||priorAdmission.contractHash!==input.contractHash
  ||!same(priorAdmission.claim,{runId:prior.claim.runId,generation:prior.claim.generation,commandId:prior.claim.commandId,ownerToken:prior.claim.ownerToken,configHash:prior.claim.configHash})
  ||priorAdmission.currentRunId!==(priorAdmission.predecessor?.runId??priorAdmission.source.runId)||!same(state.savedResult.funding,priorAdmission.funding))fail("saved-result-predecessor-invalid");
 for(const entry of priorPackage.artifacts)loaded.get(entry.ref);
 const priorInherited=await validateInterruptedPredecessor(prior,{...loaded,manifest:priorPackage,admission:priorAdmission},baseInherited,depth+1);
 validateRecoveryFunding(prior,priorAdmission,loaded.json,priorInherited);
 return addWork(priorInherited,record.accounting.work);
}

const unavailableSchema=z.object({status:z.literal("unavailable"),reason:z.string().min(1)}).strict();
const legacyAuthorityKind=z.enum(['execution-format-failure-v1','legacy-published-candidate-v1','execution-complete-before-verification-v1','legacy-published-candidate-v2']);
const sourceEligibilityFields={status:z.literal('eligible'),sourceIdentity:savedResultAdmissionSchema.shape.source,rawExecutionTokens:safe.nullable(),
 limitation:z.literal('published-candidate-only; current membership and settled accounting require controller admission')};
export const savedResultEligibilitySchema=z.union([unavailableSchema,z.object({status:z.literal('eligible'),authorityKind:legacyAuthorityKind,normalizedExecutionHash:hash}).strict(),
 z.object({status:z.literal('eligible'),authorityKind:z.literal('execution-without-final-v1'),verificationOnly:z.literal(true)}).strict()]);
export const savedResultSourceEligibilitySchema=z.union([unavailableSchema,z.object({...sourceEligibilityFields,authorityKind:legacyAuthorityKind,recoveryOf:recoveryOfSchema.refine(value=>'normalizedExecutionHash' in value&&value.normalizedExecutionHash!==undefined)}).strict(),
 z.object({...sourceEligibilityFields,authorityKind:z.literal('execution-without-final-v1'),verificationOnly:z.literal(true),
  rawExecutionTokens:safe.positive(),recoveryOf:recoveryOfSchema.refine(value=>'kind' in value&&value.kind==='verification-only-v1')}).strict()]);

function addWork(a:z.infer<typeof amount>,b:z.infer<typeof amount>):z.infer<typeof amount>{
 const value={tokens:0,activeMs:0,attempts:0,sessions:0};for(const d of ["tokens","activeMs","attempts","sessions"] as const){value[d]=a[d]+b[d];if(!Number.isSafeInteger(value[d]))fail("saved-result-lineage-invalid");}return value;
}
function validateRecoveryFunding(input:LoopStartEnvelope,admission:SavedResultAdmission,json:(ref:ArtifactRefV1)=>any,inherited:z.infer<typeof amount>):void{
 const f=admission.funding,h=f.historicalPolicy,policy=recoveryPolicyAuthoritySchema.parse(json(h.authority));
 if(!same(policy,{schema:"ccloop-recovery-policy-authority-v1",groupId:admission.source.groupId,workItemId:admission.source.workItemId,taskId:admission.source.taskId,sourceRunId:admission.source.runId,
  contractHash:admission.contractHash,accountingMode:h.accountingMode,authoredWork:h.authoredWork})||h.contractHash!==admission.contractHash||!same(f.freshGrant,input.claim.grant)
  ||f.reservation.runId!==input.claim.runId||f.reservation.revision!==admission.revision||f.reservation.workAllocationId===f.reservation.handoffAllocationId)fail("saved-result-funding-invalid");
 if(!same(f.inheritedUsage,inherited))fail("saved-result-lineage-invalid");
 if(f.kind==="legacy-fresh-grant-v1"){if(input.tokenPolicy!==undefined)fail("saved-result-funding-invalid");}
 else if(!input.tokenPolicy||input.tokenPolicy.authoredTokenCeiling!==h.authoredWork.tokens||!same(input.tokenPolicy.inheritedUsage,inherited))fail("saved-result-funding-invalid");
 for(const d of ["tokens","activeMs","attempts","sessions"] as const){
  const fresh=f.freshGrant.work[d],authored=h.authoredWork[d];
  if(fresh===0)fail("saved-result-authored-budget-exhausted");
  const total=fresh===null?null:inherited[d]+fresh;
  if((total!==null&&!Number.isSafeInteger(total))||f.fundedTotal[d]!==total)fail("saved-result-funding-invalid");
  const remaining=authored===null?null:Math.max(0,authored-(f.kind==="optional-cumulative-v1"?inherited[d]:0));
  if(remaining===0)fail("saved-result-authored-budget-exhausted");
  if(remaining!==null&&(fresh===null||fresh>remaining))fail("saved-result-funding-invalid");
 }
}

export async function assertRestoredSavedCandidate(tree:string,loaded:LoadedSavedResult):Promise<void>{
 const expected=new Map(loaded.snapshot.tree.map(e=>[e.path,e]));
 if(((await lstat(tree)).mode&0o7777)!==0o700||(await savedGit(tree,"rev-parse","HEAD")).toString().trim()!==loaded.snapshot.head)fail("saved-result-modified-during-verification");
 const index=loaded.snapshot.index.map(e=>`${e.mode} ${e.oid} 0\t${e.path}\0`).join("");
 if((await savedGit(tree,"ls-files","--stage","-z")).toString()!==index)fail("saved-result-modified-during-verification");
 async function walk(dir:string,prefix=""):Promise<void>{for(const name of await readdir(dir)){
  if(!prefix&&name===".git")continue;const path=prefix?`${prefix}/${name}`:name,entry=expected.get(path),stat=await lstat(join(dir,name));expected.delete(path);
  if(!entry||stat.isSymbolicLink()||(stat.mode&0o7777)!==entry.mode)fail("saved-result-modified-during-verification");
  if(entry.kind==="directory"){if(!stat.isDirectory())fail("saved-result-modified-during-verification");await walk(join(dir,name),path);}
  else{if(!stat.isFile()||digest(await import("node:fs/promises").then(fs=>fs.readFile(join(dir,name))))!==entry.ref.hash)fail("saved-result-modified-during-verification");}
 }}
 await walk(tree);if(expected.size)fail("saved-result-modified-during-verification");
}
