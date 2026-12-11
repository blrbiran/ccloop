import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectExecution, inspectExecution } from "../../src/control/collect.js";
import { readEvidence } from "../../src/control/evidence.js";
import { requestHandoff } from "../../src/control/handoff.js";
import * as handoff from "../../src/control/handoff.js";
import { atomicReplacePrivateFile, ensurePrivateDirectory } from "../../src/control/paths.js";
import { canonicalHash, canonicalJson, type HandoffRequestV1 } from "../../src/control/protocol.js";
import { writeAccepted } from "../../src/control/store.js";
import { runControlWorker, type ControlWorkerOptions } from "../../src/control/worker.js";
import { SINGLE_CALL_ACTIVE_MARGIN_MS } from "../../src/control/singleCall.js";
import { ClaudeAgentAdapter } from "../../src/runtime/claude/claudeAgentAdapter.js";
import { SingleCallOutputInvalid, type SingleCallRequest } from "../../src/runtime/types.js";
import { FAKE_CLAUDE_CLI, claudeInstallation, sealClaude, singleCallEnvelope } from "./agentsFixture.js";

// Orca single-call estimate (2026-09-27), spec §5.2, §5.3 and §8.2 "worker 分支": single-call work runs in the control
// worker without git and is settled like any run -- read back through collect, as Orca reads it. The fake claude CLI
// and its marker live outside sourceDir, so sourceDir holds only what the worker wrote.
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    try {
      for (const registered of JSON.parse(await readFile(join(dir, "control", "processes.json"), "utf8")) as Array<{ pgid: number }>) {
        try { process.kill(-registered.pgid, "SIGKILL"); } catch {}
      }
    } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});

async function world(mode: "script" | "usage-then-hang" | "hang", script: unknown = {}, limits = { timeoutMs: 60_000, killGraceMs: 300 }, workerOptions?: ControlWorkerOptions) {
  const sourceDir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-single-call-source-")));
  const aux = await realpath(await mkdtemp(join(tmpdir(), "ccloop-single-call-aux-")));
  dirs.push(sourceDir, aux);
  const marker = join(aux, "marker.json"), scriptPath = join(aux, "script.json");
  await writeFile(scriptPath, JSON.stringify(script));
  const command: [string, ...string[]] = mode === "script" ? [process.execPath, FAKE_CLAUDE_CLI, mode, marker, scriptPath] : [process.execPath, FAKE_CLAUDE_CLI, mode, marker];
  const sealed = await sealClaude(await claudeInstallation(command, limits));
  const envelope = singleCallEnvelope({ sourceDir, agent: sealed.selection, configHash: sealed.configHash });
  const controlDir = join(sourceDir, "control");
  await ensurePrivateDirectory(sourceDir, controlDir);
  await atomicReplacePrivateFile(sourceDir, join(controlDir, "config.json"), Buffer.from(canonicalJson(sealed.config)));
  await atomicReplacePrivateFile(sourceDir, join(controlDir, "envelope.json"), Buffer.from(canonicalJson(envelope)));
  await writeAccepted(sourceDir, {
    protocol: 1, envelopeHash: canonicalHash(envelope), executionId: "execution-1", configHash: envelope.claim.configHash,
    generation: 1, acceptedAt: new Date().toISOString(), launch: "intended", worker: null,
  });
  const worker = runControlWorker(["--source-dir", sourceDir, "--execution-id", "execution-1", "--nonce", "nonce-1"], workerOptions);
  return { sourceDir, marker, envelope, worker };
}

/** Every file under root, relative; the random call directory and content-addressed evidence names normalized. */
async function tree(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path); else files.push(relative(root, path));
    }
  };
  await walk(root);
  return files.map((path) => path.replace(/\/call-[^/]+\//, "/call-*/").replace(/evidence-[a-f0-9]{64}\.bin$/, "evidence-*.bin")).sort();
}

const bookedTokens = (events: Array<{ bucket: string; cumulative: { tokens: number } | null }>) =>
  events.map((event) => [event.bucket, event.cumulative?.tokens ?? null]);
const request = (): HandoffRequestV1 => ({ protocol: 1, requestId: "request-1", runId: "run-estimate-1", generation: 1, reason: "human", deadlineAt: new Date(Date.now() + 60_000).toISOString() });
async function waitForClosedObservation(sourceDir: string): Promise<void> {
  const root = join(sourceDir, "run", "claude", "1", "single-call");
  await expect.poll(async () => {
    try {
      const [call] = await readdir(root);
      return JSON.parse(await readFile(join(root, call!, "observed-usage.json"), "utf8")).openMessage === false;
    } catch { return false; }
  }, { timeout: 10_000 }).toBe(true);
}

function latch() {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { open, held };
}

async function replaceSource(source: string): Promise<string> {
  const original = `${source}.original`;
  await rename(source, original);
  dirs.push(original);
  await mkdir(source, { mode: 0o700 });
  await mkdir(join(source, "control"), { mode: 0o700 });
  await writeFile(join(source, "replacement"), "unrelated source\n");
  return original;
}

describe("single-call work through the control worker (Orca single-call estimate)", { timeout: 30_000 }, () => {
  it("refuses to publish a single call into a replaced source between polls", async () => {
    const reading = latch(), finishRead = latch();
    let readCount = 0;
    const original = handoff.readHandoffRequestOptional;
    const read = vi.spyOn(handoff, "readHandoffRequestOptional").mockImplementation(async (source) => {
      if (++readCount === 2) { reading.open(); await finishRead.held; }
      return original(source);
    });
    const adapter = vi.spyOn(ClaudeAgentAdapter.prototype, "singleCall").mockImplementation(async (call) => {
      await reading.held;
      await replaceSource(join(call.runDir, ".."));
      return { output: { answer: "fixture" }, tokenUsage: 15, usageEvidence: null };
    });
    let lost = false;
    let outcome: Promise<unknown> | undefined;
    try {
      const w = await world("hang", {}, undefined, { onSourceGone: () => { lost = true; } });
      outcome = w.worker.then(() => null, (error: unknown) => error);
      await expect.poll(async () => lost || (await tree(w.sourceDir)).includes("control/phases-completed.json")).toBe(true);
      expect(await tree(w.sourceDir)).toEqual(["replacement"]);
      finishRead.open();
      expect(await outcome).toMatchObject({ message: "control-source-dir-gone" });
      expect(await readFile(join(w.sourceDir, "replacement"), "utf8")).toBe("unrelated source\n");
    } finally {
      finishRead.open();
      await outcome;
      adapter.mockRestore();
      read.mockRestore();
    }
  });

  it("keeps observing source loss after it latches a handoff", async () => {
    const finishCall = latch();
    let activeSignal: AbortSignal | undefined;
    let losses = 0;
    const adapter = vi.spyOn(ClaudeAgentAdapter.prototype, "singleCall").mockImplementation(async (call) => {
      activeSignal = call.signal;
      await finishCall.held;
      throw new Error("fixture released");
    });
    let outcome: Promise<unknown> | undefined;
    try {
      const w = await world("hang", {}, undefined, { onSourceGone: () => { losses += 1; } });
      outcome = w.worker.then(() => null, (error: unknown) => error);
      await expect.poll(() => activeSignal !== undefined).toBe(true);
      expect(await requestHandoff(w.envelope, request())).toMatchObject({ kind: "latched" });
      await expect.poll(() => activeSignal?.aborted).toBe(true);
      const before = await tree(w.sourceDir);
      const accepted = await readFile(join(w.sourceDir, "control/accepted.json"));
      const original = await replaceSource(w.sourceDir);
      await expect.poll(() => losses).toBe(1);
      const foreign = `${w.sourceDir}.replacement`;
      await rename(w.sourceDir, foreign);
      dirs.push(foreign);
      await rename(original, w.sourceDir);
      finishCall.open();
      expect(await outcome).toMatchObject({ message: "control-source-dir-gone" });
      expect(await tree(w.sourceDir)).toEqual(before);
      expect(await readFile(join(w.sourceDir, "control/accepted.json"))).toEqual(accepted);
      expect(await tree(foreign)).toEqual(["replacement"]);
      expect(losses).toBe(1);
    } finally {
      finishCall.open();
      await outcome;
      adapter.mockRestore();
    }
  });
  it("W1 + W5: books the call's output, call record, usage and stop proof, and writes nothing else", async () => {
    const w = await world("script", { "single-call": { output: { answer: "forty-two" } } });
    await w.worker;

    // W5, zero-write. Read before collect, whose stop proof writes evidence of its own. No repo/, no worktrees/, no
    // loop files: the call touched git nowhere, and its cwd is still empty.
    expect(await tree(w.sourceDir)).toEqual([
      "control/accepted.json",
      "control/candidate.json",
      "control/config.json",
      "control/envelope.json",
      "control/evidence/evidence-*.bin",
      "control/evidence/evidence-*.bin",
      "control/evidence/evidence-*.bin",
      "control/evidence/evidence-*.bin",
      "control/phases-completed.json",
      "control/processes.json",
      "control/usage.json",
      "run/claude/1/single-call/call-*/observed-usage.json",
      "run/claude/1/single-call/call-*/outcome.json",
      "run/claude/1/single-call/call-*/process.json",
      "run/claude/1/single-call/call-*/request.json",
      "run/claude/1/single-call/call-*/stderr.log",
      "run/claude/1/single-call/call-*/stdout.json",
      "run/claude/1/single-call/call-*/transcript.jsonl",
      "run/claude/1/single-call/call-*/usage.json",
      "run/owner-record.json",
    ]);
    expect(await readdir(join(w.sourceDir, "run", "cwd"))).toEqual([]);
    expect((await stat(join(w.sourceDir, "run", "cwd"))).mode & 0o777).toBe(0o700);
    expect(await readFile(`${w.marker}.calls`, "utf8")).toBe("single-call\n");

    // W1, read back as Orca reads it.
    const collected = await collectExecution(w.envelope, 0);
    expect(collected.terminal).toBeNull();
    expect(bookedTokens(collected.events)).toEqual([["work", 15], ["handoff", 0]]);
    expect(collected.events[0]!.cumulative).toMatchObject({ tokens: 15, attempts: 1, sessions: 1 });
    const candidate = collected.candidate!;
    expect(candidate).toMatchObject({
      runId: "run-estimate-1", taskId: null, result: "complete", terminalOutcome: "single-call-complete",
      usageHighWater: collected.events[1]!.eventSeq, snapshot: null, missing: [], unresolvedRequestIds: [],
    });
    expect(candidate.stopProof).not.toBeNull();
    expect(candidate.artifacts).toHaveLength(1);
    expect(JSON.parse((await readEvidence(w.sourceDir, candidate.artifacts[0]!)).toString("utf8"))).toEqual({ answer: "forty-two" });
    // Controller ruling F10: the schema hash is of the exact string claude was handed after `--json-schema`, measured from
    // the fake's own argv record -- not recomputed from the in-memory envelope, whose key order accept's canonicalJson
    // rewrites before the worker ever reads it.
    const [argv] = (await readFile(`${w.marker}.argv`, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as string[]);
    const schemaArg = argv![argv!.indexOf("--json-schema") + 1]!;
    expect(JSON.parse(schemaArg)).toEqual(w.envelope.work.responseSchema);
    expect(JSON.parse((await readEvidence(w.sourceDir, candidate.handoff)).toString("utf8"))).toEqual({
      schema: "ccloop-single-call-record-v1",
      promptSha256: createHash("sha256").update(w.envelope.work.prompt, "utf8").digest("hex"),
      responseSchemaSha256: createHash("sha256").update(schemaArg, "utf8").digest("hex"),
      outcome: "complete",
      outputRef: candidate.artifacts[0],
      errorCode: null,
    });
    expect(await inspectExecution(w.envelope)).toMatchObject({ kind: "stopped" });
  });

  it("W2: an answer with no structured object fails the call, keeps its usage and leaves no output artifact", async () => {
    const w = await world("script", { "single-call": { output: null } });
    await w.worker;
    const collected = await collectExecution(w.envelope, 0);
    expect(bookedTokens(collected.events)).toEqual([["work", 15], ["handoff", 0]]);
    expect(collected.candidate).toMatchObject({ result: "failed", terminalOutcome: "single-call-failed", artifacts: [] });
    expect(collected.candidate!.stopProof).not.toBeNull();
    expect(JSON.parse((await readEvidence(w.sourceDir, collected.candidate!.handoff)).toString("utf8"))).toMatchObject({
      outcome: "failed", outputRef: null, errorCode: "single-call-output-invalid",
    });
  });

  it("W3: a handoff request stops the call at once and books what claude streamed before it as the cumulative", async () => {
    const w = await world("usage-then-hang");
    await waitForClosedObservation(w.sourceDir);
    const latched = request();
    const latchedAt = Date.now();
    expect(await requestHandoff(w.envelope, latched)).toEqual({ kind: "latched", requestId: "request-1" });
    await w.worker;
    // Not waited out: the request's deadline is a minute away (spec §5.3).
    expect(Date.now() - latchedAt).toBeLessThan(15_000);
    const collected = await collectExecution(w.envelope, 0);
    expect(bookedTokens(collected.events)).toEqual([["work", 1109], ["handoff", 0]]);
    const candidate = collected.candidate!;
    expect(candidate).toMatchObject({ result: "partial", terminalOutcome: "single-call-aborted", artifacts: [], unresolvedRequestIds: [] });
    expect(candidate.stopProof).not.toBeNull();
    expect(JSON.parse((await readEvidence(w.sourceDir, candidate.handoff)).toString("utf8"))).toMatchObject({ outcome: "aborted", outputRef: null, errorCode: null });
    expect(await requestHandoff(w.envelope, latched)).toEqual({ kind: "complete", requestId: "request-1", checkpointId: candidate.checkpointId });
  });

  it("W4: a call stopped before claude streamed anything books no work usage (null, never 0)", async () => {
    const w = await world("hang");
    await expect.poll(async () => {
      try { return (JSON.parse(await readFile(join(w.sourceDir, "control", "processes.json"), "utf8")) as unknown[]).length; } catch { return 0; }
    }, { timeout: 10_000 }).toBe(1);
    expect(await requestHandoff(w.envelope, request())).toEqual({ kind: "latched", requestId: "request-1" });
    await w.worker;
    const collected = await collectExecution(w.envelope, 0);
    expect(bookedTokens(collected.events)).toEqual([["work", null], ["handoff", 0]]);
    expect(collected.candidate).toMatchObject({ result: "partial", terminalOutcome: "single-call-aborted" });
    expect(collected.candidate!.stopProof).not.toBeNull();
  });

  // Final review of the single-call estimate (2026-09-28), C1: a call that timed out still spent what claude streamed
  // before the time limit; that is booked as the work cumulative, as an abort's is, so Orca never reads it as unknown.
  it("W6: a call that times out after claude streamed a closed message books that usage and fails claude-timeout", async () => {
    // The installation's limit is the shorter one here (3 s against the grant's 60 s less the margin).
    const w = await world("usage-then-hang", {}, { timeoutMs: 3_000, killGraceMs: 300 });
    await w.worker;
    const collected = await collectExecution(w.envelope, 0);
    expect(bookedTokens(collected.events)).toEqual([["work", 1109], ["handoff", 0]]);
    expect(collected.candidate).toMatchObject({ result: "failed", terminalOutcome: "single-call-failed", artifacts: [] });
    expect(JSON.parse((await readEvidence(w.sourceDir, collected.candidate!.handoff)).toString("utf8"))).toMatchObject({
      outcome: "failed", outputRef: null, errorCode: "claude-timeout",
    });
  });

  it("W7: a call that exits with an error before any stream books no work usage (null, never 0)", async () => {
    const w = await world("script", {});
    await w.worker;
    const collected = await collectExecution(w.envelope, 0);
    expect(bookedTokens(collected.events)).toEqual([["work", null], ["handoff", 0]]);
    expect(JSON.parse((await readEvidence(w.sourceDir, collected.candidate!.handoff)).toString("utf8"))).toMatchObject({
      outcome: "failed", outputRef: null, errorCode: "claude-exit-error",
    });
  });

  // C2: a call that ran to its end with no structured object, while a handoff request aborted the worker's signal in
  // the same moment, is still a finished call -- its measured usage and its code are kept, not read as a stop.
  it("W8: an output-invalid call that raced a handoff request keeps its usage and single-call-output-invalid", async () => {
    let envelopeReady!: (envelope: Awaited<ReturnType<typeof world>>["envelope"]) => void;
    const ready = new Promise<Awaited<ReturnType<typeof world>>["envelope"]>((resolve) => { envelopeReady = resolve; });
    const spy = vi.spyOn(ClaudeAgentAdapter.prototype, "singleCall").mockImplementation(async (call: SingleCallRequest) => {
      expect(await requestHandoff(await ready, request())).toEqual({ kind: "latched", requestId: "request-1" });
      await expect.poll(() => call.signal?.aborted ?? false, { timeout: 10_000 }).toBe(true);
      throw new SingleCallOutputInvalid(join(call.runDir, "call-injected"), 15, null);
    });
    try {
      const w = await world("hang");
      envelopeReady(w.envelope);
      await w.worker;
      expect(spy).toHaveBeenCalledTimes(1);
      const collected = await collectExecution(w.envelope, 0);
      expect(bookedTokens(collected.events)).toEqual([["work", 15], ["handoff", 0]]);
      expect(JSON.parse((await readEvidence(w.sourceDir, collected.candidate!.handoff)).toString("utf8"))).toMatchObject({
        outcome: "failed", outputRef: null, errorCode: "single-call-output-invalid",
      });
    } finally { spy.mockRestore(); }
  });

  // Orca spec 2026-10-27-single-call-unknown-usage-settlement §4 C2: the record carries the observed lower bound whenever
  // the outcome is not complete -- a call a handoff request stopped included (Orca review m5, session 3cd8fb02, asked for
  // this criterion; Orca session e236bbe4 kept the behaviour). Orca shows the bound when a person settles a call a stop
  // closed; it is never booked: the work usage stays null.
  it("W10: a call a handoff request stopped keeps the adapter's lower bound in its aborted record, never as usage", async () => {
    let envelopeReady!: (envelope: Awaited<ReturnType<typeof world>>["envelope"]) => void;
    const ready = new Promise<Awaited<ReturnType<typeof world>>["envelope"]>((resolve) => { envelopeReady = resolve; });
    const spy = vi.spyOn(ClaudeAgentAdapter.prototype, "singleCall").mockImplementation(async (call: SingleCallRequest) => {
      expect(await requestHandoff(await ready, request())).toEqual({ kind: "latched", requestId: "request-1" });
      await expect.poll(() => call.signal?.aborted ?? false, { timeout: 10_000 }).toBe(true);
      throw Object.assign(new Error("injected-stop"), { usageLowerBound: 133 });
    });
    try {
      const w = await world("hang");
      envelopeReady(w.envelope);
      await w.worker;
      expect(spy).toHaveBeenCalledTimes(1);
      const collected = await collectExecution(w.envelope, 0);
      expect(bookedTokens(collected.events)).toEqual([["work", null], ["handoff", 0]]);
      expect(collected.candidate).toMatchObject({ result: "partial", terminalOutcome: "single-call-aborted" });
      expect(JSON.parse((await readEvidence(w.sourceDir, collected.candidate!.handoff)).toString("utf8"))).toMatchObject({
        outcome: "aborted", outputRef: null, errorCode: null, usageLowerBound: { tokens: 133 },
      });
    } finally { spy.mockRestore(); }
  });

  // C3: the call's time limit leaves SINGLE_CALL_ACTIVE_MARGIN_MS under the grant, so the elapsed time the worker
  // reports cannot run past grant.work.activeMs. Read from the request the adapter was actually handed.
  it("W9: hands the adapter a time limit of the grant's activeMs less the 10 s margin", async () => {
    const received: number[] = [];
    const original = ClaudeAgentAdapter.prototype.singleCall;
    const spy = vi.spyOn(ClaudeAgentAdapter.prototype, "singleCall").mockImplementation(async function (this: ClaudeAgentAdapter, call: SingleCallRequest) {
      received.push(call.timeoutMs);
      return original.call(this, call);
    });
    try {
      const w = await world("script", { "single-call": { output: { answer: "a" } } });
      await w.worker;
      expect(SINGLE_CALL_ACTIVE_MARGIN_MS).toBe(10_000);
      expect(w.envelope.claim.grant.work.activeMs).toBe(60_000);
      expect(received).toEqual([50_000]);
    } finally { spy.mockRestore(); }
  });
});
