import { describe, expect, it } from "vitest";
import { CodexUsageFold, decodeCodexResult, decodeCodexUsage, parseCodexConfig, phaseJsonSchema } from "../../../src/runtime/codex/protocol.js";

const config = { command: [process.execPath], model: "fixture; touch nope", budgetMode: "soft", sandbox: "read-only", timeoutMs: 1000, killGraceMs: 10 };
const final = JSON.stringify({ summary: "inspect target", primaryTargetPaths: ["answer.txt"] });
const event = (usage: unknown) => JSON.stringify({ type: "turn.completed", usage }) + "\n";
const good = event({ input_tokens: 12, cached_input_tokens: 8, output_tokens: 3 });
const reconnectMessage = "Reconnecting... 1/5 (stream disconnected before completion: TokenSwitch: timeout: request timeout: error sending request for url (https://example.invalid/responses) (504: you can retry your request))";

describe("Codex protocol", () => {
  it("accepts model as data and validates all config fields", () => expect(parseCodexConfig(config)).toEqual(config));
  it.each([
    {command: []}, {command:["codex"]}, {model:""}, {model:" "}, {budgetMode:"strict"},
    {sandbox:"danger-full-access"}, {timeoutMs:0}, {timeoutMs:1.5}, {killGraceMs:-1}, {extra:"oops"},
  ])("refuses invalid configuration %j", (change) => expect(() => parseCodexConfig({...config,...change})).toThrow("codex-config-invalid"));
  it("counts cached input once, identical repeated completion once, and preserves evidence", () => {
    expect(decodeCodexResult("plan", good + good, final)).toEqual({
      summary: "inspect target", primaryTargetPaths: ["answer.txt"], tokenUsage:15,
      usageEvidence: {usageStatus:"present", fields:{input_tokens:{status:"finite",value:12},output_tokens:{status:"finite",value:3},inputTokens:{status:"absent"},outputTokens:{status:"absent"}}, selectedInputField:"input_tokens",selectedOutputField:"output_tokens",normalizedTotal:15},
    });
  });
  it("refuses synthesized zero usage", () => expect(() => decodeCodexResult("plan", event({input_tokens:0,output_tokens:0}), final)).toThrow("codex-usage-unavailable"));
  it.each([
    null, {}, {input_tokens:1}, {input_tokens:-1,output_tokens:2}, {input_tokens:1.5,output_tokens:2},
    {input_tokens:"1",output_tokens:2}, {input_tokens:Number.MAX_SAFE_INTEGER,output_tokens:2},
    {input_tokens:12,output_tokens:3,cached_input_tokens:13}, {input_tokens:12,output_tokens:3,reasoning_output_tokens:4},
  ])("refuses invalid usage %j", usage => expect(() => decodeCodexResult("plan", event(usage), final)).toThrow("codex-usage-invalid"));
  it("does not accept a payload without completion", () => expect(() => decodeCodexResult("plan", "", final)).toThrow("codex-no-completion"));
  it("rejects conflicting completed totals", () => expect(() => decodeCodexResult("plan", good+event({input_tokens:14,output_tokens:3}),final)).toThrow("codex-conflicting-completion"));
  it.each(["turn.failed","error"])("never hides %s behind later completion", type => expect(() => decodeCodexResult("plan",JSON.stringify({type})+"\n"+good,final)).toThrow("codex-event-error"));
  it("accepts a recognized reconnect error only when a later completion follows", () => {
    const reconnect = JSON.stringify({ type: "error", message: reconnectMessage });
    const events = reconnect + "\n" + good;
    const fold = new CodexUsageFold();
    fold.push({ kind: "row", row: JSON.parse(reconnect) });
    fold.push({ kind: "row", row: JSON.parse(event({ input_tokens: 12, output_tokens: 3 })) });
    expect(fold.value().tokenUsage).toBe(15);
    expect(decodeCodexUsage(events, true).tokenUsage).toBe(15);
    expect(decodeCodexResult("plan", events, final).tokenUsage).toBe(15);
    expect(() => decodeCodexUsage(reconnect + "\n", true)).toThrow("codex-event-error");
  });
  // Orca tester #519: codex words the reason after the retry counter per cause, so only the prefix is read; a later
  // turn.completed is what makes the row harmless (the test above and below keep it fatal without one).
  // Ruling: human, 2026-12-03, Orca session 9dc99821 (relayed verbatim by its controller): 「ccloop #519 那条测试，回「同意改写，按 (a)+(b)」」.
  // It names "rejects reconnect-like near matches even when a later completion follows" (from 17d6961), which held that any
  // reconnect row not in the exact 504-sample wording stays fatal even when the turn completes. Rewritten whole into the two
  // tests below: (a) any wording after "Reconnecting... k/N" (1 <= k <= N) is recoverable only when a turn.completed follows;
  // (b) a row that does not start with that counter stays fatal even when the turn completes.
  it("accepts any wording after the reconnect counter when a later completion follows", () => {
    const reworded = [
      reconnectMessage + " trailing text",
      "Reconnecting... 1/5 (stream disconnected before completion: request failed)",
      "Reconnecting... 2/5 (stream disconnected before completion: idle timeout waiting for SSE)",
      "Reconnecting... 5/5",
    ];
    for (const message of reworded) {
      const reconnect = JSON.stringify({ type: "error", message }) + "\n";
      expect(decodeCodexUsage(reconnect + good, true).tokenUsage).toBe(15);
      expect(() => decodeCodexUsage(reconnect, true)).toThrow("codex-event-error");
    }
  });
  it("rejects rows that do not start with codex's reconnect counter even when a later completion follows", () => {
    const nonReconnects = [
      reconnectMessage.replace("1/5", "2/1"),
      reconnectMessage.replace("1/5", "0/5"),
      reconnectMessage.replace("1/5", "1/"),
      reconnectMessage.replace("1/5", "15"),
      "reconnecting... 1/5 (idle timeout)",
      "Reconnecting 1/5 (idle timeout)",
      "stream error: Reconnecting... 1/5 (idle timeout)",
      "fixture mid-stream error",
    ];
    for (const message of nonReconnects) {
      const events = JSON.stringify({ type: "error", message }) + "\n" + good;
      expect(() => decodeCodexUsage(events)).toThrow("codex-event-error");
    }
    expect(() => decodeCodexUsage(JSON.stringify({ type: "error" }) + "\n" + good)).toThrow("codex-event-error");
  });
  it("keeps a reconnect error fatal after completion and when a turn fails", () => {
    const reconnect = JSON.stringify({ type: "error", message: reconnectMessage });
    expect(() => decodeCodexUsage(good + reconnect + "\n")).toThrow("codex-event-error");
    expect(() => decodeCodexUsage(reconnect + "\n" + JSON.stringify({ type: "turn.failed" }) + "\n" + good)).toThrow("codex-event-error");
  });
  it.each(["not json\n", "null\n", "{}\n"])("rejects malformed event %s", raw => expect(() => decodeCodexResult("plan",raw+good,final)).toThrow("codex-events-invalid"));
  it("allows unknown typed events", () => expect(decodeCodexResult("plan",'{"type":"future.event"}\n'+good,final).tokenUsage).toBe(15));
  it.each(["oops", "{}", '{"summary":2,"primaryTargetPaths":[]}', JSON.stringify({...JSON.parse(final),tokenUsage:1}),JSON.stringify({...JSON.parse(final),usageEvidence:{}})])("rejects malformed or invented model evidence %s", raw => expect(() => decodeCodexResult("plan",good,raw)).toThrow("codex-result-invalid"));
  it("validates partial execution separately from complete execution", () => {
    const body = {changedFiles:["answer.txt"],diffPatch:"patch",commandOutputs:[],stdoutStderrLog:"log",completionStatus:"partial",failureType:"timeout",failureMessage:"interrupted"};
    expect(decodeCodexResult("execute",good,JSON.stringify(body))).toMatchObject({...body,tokenUsage:15});
    expect(() => decodeCodexResult("execute",good,JSON.stringify({...body,failureMessage:undefined}))).toThrow("codex-result-invalid");
  });
  it("validates the verifier result and rejects another phase", () => {
    const body={approved:false,rejectCategory:"check",primaryTargetPaths:[],failingCommand:null,safeToRetry:false,evidence:[],pauseSignals:[],stopSignals:[]};
    expect(decodeCodexResult("verify",good,JSON.stringify(body))).toMatchObject(body);
    expect(() => decodeCodexResult("verify",good,final)).toThrow("codex-result-invalid");
  });
  it("gives the provider strict business-only schemas", () => {
    expect(phaseJsonSchema("plan")).toEqual({type:"object",properties:{summary:{type:"string"},primaryTargetPaths:{type:"array",items:{type:"string"}}},required:["summary","primaryTargetPaths"],additionalProperties:false});
    expect(phaseJsonSchema("verify")).toMatchObject({additionalProperties:false,properties:{failingCommand:{type:["string","null"]}}});
    expect(phaseJsonSchema("execute")).toHaveProperty("anyOf");
  });
});
