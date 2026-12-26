import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, mkdir, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCodexPhase } from "../../../src/runtime/codex/runCodexPhase.js";
import type { AttemptContext } from "../../../src/runtime/types.js";
import type { CodexConfig } from "../../../src/runtime/codex/protocol.js";
import { loadScaledMs } from "../../helpers/loadScale.js";
const fake=fileURLToPath(new URL("../../fixtures/fake-codex.mjs",import.meta.url));
const read=async(p:string)=>readFile(p,"utf8");
const alive=async(pid:number)=>promisify(execFile)("ps",["-o","stat=","-p",String(pid)]).then(r=>r.stdout.trim().length>0&&!r.stdout.trim().startsWith("Z"),()=>false);
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const f of cleanup.splice(0).reverse()) await f();});
async function fixture(mode="ok") {
  const dir=await realpath(await mkdtemp(join(tmpdir(),"codex-phase-")));
  cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const marker=join(dir,"marker");
  const config:CodexConfig={command:[process.execPath,fake,mode,marker],model:"fixture;touch nope",budgetMode:"soft",sandbox:"workspace-write",timeoutMs:4000,killGraceMs:50};
  const context={worktreePath:dir,runDir:join(dir,"run"),attempt:1,state:{budgetSnapshot:{timeRemainingMs:5000}}} as AttemptContext;
  cleanup.push(async()=>{for(const p of [marker,marker+".child"]) {try{const raw=await read(p);const pid=p===marker?JSON.parse(raw).pid:Number(raw);if(await alive(pid))process.kill(pid,"SIGKILL");}catch{}}});
  return {dir,marker,config,context};
}
describe("Codex phase process",()=>{
  it("observes complete stdout rows per line without changing raw evidence or decoding",async()=>{
    const f=await fixture("split-utf8");const before=Date.now();
    const r=await runCodexPhase(f.config,{phase:"execute",prompt:"p",context:f.context});const after=Date.now();
    expect(r.reason).toBe("completed");
    const raw=(await read(join(r.evidenceDir,"events.jsonl"))).trim().split("\n");
    const observed=(await read(join(r.evidenceDir,"transcript.jsonl"))).trim().split("\n");
    expect(observed).toHaveLength(raw.length*2);
    let atBytes=0;
    for(let i=0;i<raw.length;i++){
      expect(observed[2*i]).toBe(raw[i]);
      const marker=JSON.parse(observed[2*i+1]!) as {type:string;atBytes:number;ccloopObservedAt:number};
      expect(marker).toMatchObject({type:"ccloop.line-observed",atBytes});
      expect(Number.isSafeInteger(marker.ccloopObservedAt)&&marker.ccloopObservedAt>=before&&marker.ccloopObservedAt<=after).toBe(true);
      atBytes+=Buffer.byteLength(raw[i]+"\n")+Buffer.byteLength(observed[2*i+1]+"\n");
    }
    expect(r.events).toContain("中文");
  });
  it("uses exact safe argv, cwd, stdin and private raw evidence",async()=>{
    const f=await fixture(); const r=await runCodexPhase(f.config,{phase:"plan",prompt:"prompt 中文",context:f.context});
    expect(r.reason).toBe("completed");const m=JSON.parse(await read(f.marker));
    expect(m).toMatchObject({cwd:f.dir,prompt:"prompt 中文"});
    expect(m.args).toEqual(["--json","--ephemeral","--color","never","--model","fixture;touch nope","--sandbox","read-only","-C",f.dir,"--output-schema",join(r.evidenceDir,"schema.json"),"-o",join(r.evidenceDir,"final.json"),"-"]);
    expect(await read(join(r.evidenceDir,"events.jsonl"))).toBe(r.events);
    expect(await read(join(r.evidenceDir,"stderr.log"))).toBe("fixture stderr 中文\n");
    expect((await stat(r.evidenceDir)).mode&0o777).toBe(0o700);
    expect((await stat(join(r.evidenceDir,"events.jsonl"))).mode&0o777).toBe(0o600);
    expect(JSON.parse(await read(join(r.evidenceDir,"process.json")))).toMatchObject({pid:m.pid,pgid:m.pid});
  });
  it("uses execute sandbox and reconstructs split UTF8",async()=>{
    const f=await fixture("split-utf8");const r=await runCodexPhase(f.config,{phase:"execute",prompt:"p",context:f.context});
    expect(r.events).toContain("中文");expect(r.events).not.toContain("�");
    expect(JSON.parse(await read(f.marker)).args).toContain("workspace-write");
  });
  it("does not launch an already aborted request",async()=>{
    const f=await fixture();const a=new AbortController();a.abort();
    expect((await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:{...f.context,abortSignal:a.signal}})).reason).toBe("aborted");
    await expect(read(f.marker)).rejects.toThrow();
  });
  it("does not spawn with exhausted time",async()=>{
    const f=await fixture();f.context.state.budgetSnapshot.timeRemainingMs=0;
    expect((await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context})).reason).toBe("timeout");
    await expect(read(f.marker)).rejects.toThrow();
  });
  it("does not fall back when absolute executable is missing",async()=>{
    const f=await fixture();f.config.command=[join(f.dir,"missing-codex")];
    expect((await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context})).reason).toBe("spawn-error");
    await expect(read(f.marker)).rejects.toThrow();
  });
  it.each(["nonzero","missing-final","symlink"])("refuses %s output",async(mode)=>{
    const f=await fixture(mode);const r=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    expect(r.reason).toBe(mode==="nonzero"?"exit-error":"io-error");
  },10000);
  // Ruling O5 (Orca session 0e13a9b7): 「同意。但是我们这里可能要定一下最大能支持多大的输出。作为一个hard limit ，比如1G」, Orca spec
  // 2026-10-23-live-transcript-design.md §11.2 (a): a call printing past 16 MiB and under 1 GiB completes; events.jsonl stays
  // capped at 16 MiB (cut at a line end, labelled stdoutTruncated) and transcript.jsonl (cap 128 MiB) holds the whole stream.
  // User request #320 (2026-11-17): raw events keep their bytes; transcript objects get adjacent receipt markers.
  it("completes a call printing past 16 MiB and under 1 GiB, its evidence capped and its transcript whole",async()=>{
    const f=await fixture("large-stream");f.config.timeoutMs=60000;f.context.state.budgetSnapshot.timeRemainingMs=60000;
    const r=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    expect(r.reason).toBe("completed");expect(r.final).not.toBeNull();
    const events=await readFile(join(r.evidenceDir,"events.jsonl")),transcript=await readFile(join(r.evidenceDir,"transcript.jsonl"));
    expect(transcript.length).toBeGreaterThan(17*1024*1024);expect(transcript.at(-1)).toBe(10);
    expect(transcript.toString("utf8")).toContain('"type":"turn.completed"');
    expect(events.length).toBeLessThanOrEqual(16*1024*1024);expect(events.length).toBeGreaterThan(15*1024*1024);expect(events.at(-1)).toBe(10);
    expect(transcript.toString("utf8").split("\n")[0]).toBe(events.toString("utf8").split("\n")[0]);expect(JSON.parse(transcript.toString("utf8").split("\n")[1]!).type).toBe("ccloop.line-observed");
    expect(JSON.parse(await read(join(r.evidenceDir,"outcome.json")))).toMatchObject({reason:"completed",stdoutTruncated:true,transcriptTruncatedAt:null});
  },90000);
  // Ruling O5 (as above), spec §11.2 (b): a call whose stdout passes 1 GiB is stopped with output-limit.
  it("stops a call printing past 1 GiB with output-limit",async()=>{
    const f=await fixture("flood");f.config.timeoutMs=120000;f.context.state.budgetSnapshot.timeRemainingMs=120000;
    const r=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    expect(r.reason).toBe("output-limit");
    // Review I4 (Orca session ffec7b28): the flood has no newline, so the transcript is cut back to 0 and holds only its marker.
    expect(JSON.parse(await read(join(r.evidenceDir,"outcome.json")))).toMatchObject({reason:"output-limit",stdoutTruncated:true,transcriptTruncatedAt:0});
    expect(await read(join(r.evidenceDir,"transcript.jsonl"))).toBe('{"type":"ccloop.transcript-truncated","atBytes":0}\n');
    const {pid}=JSON.parse(await read(f.marker));await expect.poll(()=>alive(pid),{timeout:2000}).toBe(false);
  },150000);
  it("never reuses a preceding final message",async()=>{
    const f=await fixture();const a=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    f.config.command[2]="missing-final";const b=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    expect(b.evidenceDir).not.toBe(a.evidenceDir);expect(b.reason).toBe("io-error");expect(b.final).toBeNull();
  });
  it("kills a TERM-ignoring process before returning abort",async()=>{
    const f=await fixture("ignore-term");
    // The process must get to run its TERM handler before the KILL: 50 ms was too short at load 50.
    f.config.killGraceMs=loadScaledMs(500);
    const a=new AbortController();const p=runCodexPhase(f.config,{phase:"execute",prompt:"p",context:{...f.context,abortSignal:a.signal}});
    await expect.poll(()=>read(f.marker).then(JSON.parse).catch(()=>null),{timeout:2000}).not.toBeNull();
    const {pid}=JSON.parse(await read(f.marker));expect(await alive(pid)).toBe(true);a.abort();
    expect((await p).reason).toBe("aborted");await expect.poll(()=>alive(pid),{timeout:2000}).toBe(false);
    expect(await read(f.marker+".term")).toContain("TERM");
  },10000);
  it("times out a hanging process without external cancellation",async()=>{
    const f=await fixture("hang");f.config.timeoutMs=500;
    const p=runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    await expect.poll(()=>read(f.marker).catch(()=>null),{timeout:2000}).not.toBeNull();
    const {pid}=JSON.parse(await read(f.marker));expect((await p).reason).toBe("timeout");
    await expect.poll(()=>alive(pid),{timeout:2000}).toBe(false);
  },3000);
  it("reaps same-group pipe holders before test cleanup",async()=>{
    const f=await fixture("child-holds-pipe");const p=runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    await expect.poll(()=>read(f.marker+".child").catch(()=>null),{timeout:2000}).not.toBeNull();
    const pid=Number(await read(f.marker+".child"));expect(await alive(pid)).toBe(true);
    expect((await p).reason).toBe("completed");await expect.poll(()=>alive(pid),{timeout:2000}).toBe(false);
  },6000);
  it("retains raw stderr while the process is still running",async()=>{
    const f=await fixture("ignore-term");const a=new AbortController();
    const p=runCodexPhase(f.config,{phase:"execute",prompt:"p",context:{...f.context,abortSignal:a.signal}});
    try {
      await expect.poll(()=>read(f.marker).catch(()=>null),{timeout:2000}).not.toBeNull();
      const {readdir}=await import("node:fs/promises");
      const root=join(f.context.runDir,"codex","1","execute");const [call]=await readdir(root);
      await expect.poll(()=>read(join(root,call!,"stderr.log")),{timeout:1000}).toContain("fixture stderr");
    } finally {a.abort();await p;}
  });
  it("labels truncated evidence explicitly",async()=>{
    const f=await fixture("output-limit");const r=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context});
    expect(await read(join(r.evidenceDir,"outcome.json"))).toContain('"stdoutTruncated": true');
  });

  it("returns its own deadline result before the test watchdog",async()=>{
    const f=await fixture("hang");f.config.timeoutMs=500;const a=new AbortController();
    const p=runCodexPhase(f.config,{phase:"plan",prompt:"p",context:{...f.context,abortSignal:a.signal}});
    let timer:NodeJS.Timeout|undefined;
    try {expect(await Promise.race([p.then(r=>r.reason),new Promise(resolve=>{timer=setTimeout(()=>resolve("test-watchdog"),2000);})])).toBe("timeout");}
    finally {clearTimeout(timer);a.abort();await p;}
  },10000);

});

describe("Codex skill phase lifetime",()=>{
 it.each(["plan","execute","verify"] as const)("loads and cleans snapshot skills in %s",async(phase)=>{
  const f=await fixture();const skills=join(f.dir,"snapshot","skills");await mkdir(join(skills,"selected"),{recursive:true});await writeFile(join(skills,"selected","SKILL.md"),"unique skill");
  const work=join(f.dir,"work");await mkdir(work);f.context.worktreePath=work;
  const r=await runCodexPhase(f.config,{phase,prompt:"p",context:f.context},{FAKE_CODEX_SKILL_PATH:".agents/skills/selected/SKILL.md"},skills);
  expect(r.reason).toBe("completed");expect(await read(f.marker+".skills")).toBe("unique skill");await expect(lstat(join(work,".agents"))).rejects.toMatchObject({code:"ENOENT"});
 });
 it.each(["nonzero","hang","ignore-term"])("keeps links during %s and cleans after child closes",async(mode)=>{
  const f=await fixture(mode);const skills=join(f.dir,"snapshot","skills");await mkdir(join(skills,"selected"),{recursive:true});await writeFile(join(skills,"selected","SKILL.md"),"unique skill");const work=join(f.dir,"work");await mkdir(work);f.context.worktreePath=work;f.config.timeoutMs=500;
  const a=new AbortController();const p=runCodexPhase(f.config,{phase:"execute",prompt:"p",context:{...f.context,abortSignal:a.signal}},{FAKE_CODEX_SKILL_PATH:".agents/skills/selected/SKILL.md"},skills);
  if(mode!=="nonzero") {await expect.poll(()=>read(f.marker+".skills").catch(()=>null)).toBe("unique skill");expect(await read(join(work,".agents/skills/selected/SKILL.md"))).toBe("unique skill");if(mode==="ignore-term")a.abort();}
  const r=await p;expect(r.reason).toBe(mode==="nonzero"?"exit-error":mode==="hang"?"timeout":"aborted");const {pid}=JSON.parse(await read(f.marker));expect(await alive(pid)).toBe(false);await expect(lstat(join(work,".agents"))).rejects.toMatchObject({code:"ENOENT"});
 });
 it("records a setup collision before spawning",async()=>{
  const f=await fixture();const skills=join(f.dir,"snapshot","skills");await mkdir(join(skills,"selected"),{recursive:true});const work=join(f.dir,"work");await mkdir(join(work,".agents/skills/selected"),{recursive:true});f.context.worktreePath=work;
  const r=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context},undefined,skills);
  expect(r.reason).toBe("codex-skills-path-conflict:selected");expect(await read(join(r.evidenceDir,"outcome.json"))).toContain("codex-skills-path-conflict:selected");await expect(read(f.marker+".argv")).rejects.toThrow();
 });
 it("records cleanup failure and retains the publication blocker",async()=>{
  const f=await fixture();const skills=join(f.dir,"snapshot","skills");await mkdir(join(skills,"selected"),{recursive:true});await writeFile(join(skills,"selected","SKILL.md"),"unique skill");const work=join(f.dir,"work");await mkdir(work);f.context.worktreePath=work;
  const r=await runCodexPhase(f.config,{phase:"plan",prompt:"p",context:f.context},{FAKE_CODEX_SKILL_PATH:".agents/skills/selected/SKILL.md",FAKE_CODEX_REPLACE_SKILL:"1"},skills);
  expect(r.reason).toMatch(/^codex-skills-cleanup-failed:/);expect(await read(join(r.evidenceDir,"outcome.json"))).toContain("codex-skills-cleanup-failed:");expect(await read(work+".codex-skills-pending")).toBe(skills);
 });
});
