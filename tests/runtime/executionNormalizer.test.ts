import { describe, expect, it } from "vitest";
import { normalizeExecutionFinal } from "../../src/runtime/executionNormalizer.js";
const complete = { commandOutputs:["ran"], stdoutStderrLog:"ok" };
const partial = {...complete,completionStatus:"partial",failureType:"error",failureMessage:"stopped"};
describe("strict execution normalization",()=>{
  for (const body of [complete, partial]) for (const wrapped of [false,true]) for (const decorated of [false,true]) {
    it(`accepts ${body===partial?"partial":"complete"} ${wrapped?"envelope":"direct"} ${decorated?"decorated":"whole"}`,()=>{
      const text=JSON.stringify(wrapped?{result:body}:body);
      expect(normalizeExecutionFinal(decorated?`Done: ${text}`:text)).toMatchObject({status:"available",execution:body});
    });
  }
  it.each([
    JSON.stringify({...complete,extra:1}), JSON.stringify({result:complete,extra:1}), JSON.stringify([complete]),
    `Answer ${JSON.stringify(complete)} then {"commandOutputs":"bad"}`,
    `Answer ${JSON.stringify({result:complete})} then {"result":{}}`,
    `Answer ${JSON.stringify(complete)} then {`,
    `Answer ${JSON.stringify(complete)} then {broken}`,
    JSON.stringify({result:{...complete,stdoutStderrLog:undefined}}),
  ])("refuses ambiguous, hidden, incompatible or incomplete output %#",text=>expect(normalizeExecutionFinal(text).status).toBe("unavailable"));
  it("counts an envelope and direct repeated body as one semantic answer",()=>{
    expect(normalizeExecutionFinal(`One ${JSON.stringify({result:complete})} again ${JSON.stringify(complete)}`).status).toBe("available");
  });
  it("treats established reports as opaque but retains original lossy identity",()=>{
    const a={...complete,taskResult:{changedFiles:"opaque",bad:"a".repeat(200000)}};
    const b={...complete,taskResult:{changedFiles:"opaque",bad:"b".repeat(200000)}};
    expect(normalizeExecutionFinal(`Done ${JSON.stringify(a)}`).status).toBe("available");
    expect(normalizeExecutionFinal(`One ${JSON.stringify(a)} two ${JSON.stringify({result:b})}`).status).toBe("unavailable");
  });
  // Spec 2026-12-26-observed-execution-design.md §2.1 (the person's approval of 2026-12-26).
  it("drops a reported file list and patch, whatever they hold, since git says what changed",()=>{
    expect(normalizeExecutionFinal(JSON.stringify({...complete,changedFiles:"nonsense",diffPatch:[1]}))).toMatchObject({status:"available",execution:complete});
    const read=normalizeExecutionFinal(JSON.stringify({...complete,changedFiles:["a"],diffPatch:"p"}));
    expect(Object.keys((read as {execution:object}).execution).sort()).toEqual(["commandOutputs","stdoutStderrLog"]);
  });
  it("reads unfinished as a partial outcome naming what is left, bounded, and an empty one as nothing left",()=>{
    expect(normalizeExecutionFinal(JSON.stringify({...complete,unfinished:" the docs "}))).toMatchObject({execution:{...complete,completionStatus:"partial",failureType:"error",failureMessage:"the docs"}});
    expect((normalizeExecutionFinal(JSON.stringify({...complete,unfinished:"x".repeat(5000)})) as {execution:{failureMessage:string}}).execution.failureMessage).toHaveLength(4000);
    for(const none of ["","  ",null,false,"none","None.","N/A",[]]) expect((normalizeExecutionFinal(JSON.stringify({...complete,unfinished:none})) as {execution:object}).execution).toEqual(complete);
  });
  it("does not lose finished work over a slip in what the answer says beside its two required fields",()=>{
    const read=(extra:object)=>(normalizeExecutionFinal(JSON.stringify({...complete,...extra})) as {execution:Record<string,unknown>}).execution;
    expect(read({unfinished:["the docs","the tests"]})).toMatchObject({completionStatus:"partial",failureMessage:"the docs\nthe tests"});
    expect(read({completionStatus:"complete",failureType:null,failureMessage:null})).toEqual(complete);
    expect(read({completionStatus:"partial"})).toMatchObject({completionStatus:"partial",failureType:"error",failureMessage:"the answer does not say what is left"});
    expect(read({unfinished:null,completionStatus:"partial",failureType:"timeout",failureMessage:"m"})).toMatchObject({completionStatus:"partial",failureType:"timeout",failureMessage:"m"});
  });
  it("replays an answer captured before 2026-12-26 with the frozen decoder: accepted as captured, refused as refused",()=>{
    const old={changedFiles:["answer.txt"],diffPatch:"patch",...complete};
    expect(normalizeExecutionFinal(JSON.stringify(old),"strict-execution-v1")).toMatchObject({status:"available",execution:old});
    for(const refused of [complete,{...old,diffPatch:2},{...old,unfinished:"x"},{...old,completionStatus:"partial"}])
      expect(normalizeExecutionFinal(JSON.stringify(refused),"strict-execution-v1").status).toBe("unavailable");
  });
  it("fails closed on scanner depth overflow",()=>{
    expect(normalizeExecutionFinal(`Done {"result":${'{"a":'.repeat(1001)}{}${'}'.repeat(1001)}}`)).toMatchObject({status:"unavailable",diagnostic:{hidden:true}});
  });
});
