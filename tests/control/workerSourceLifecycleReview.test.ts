import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as handoff from "../../src/control/handoff.js";
import { atomicReplacePrivateFile, ensurePrivateDirectory } from "../../src/control/paths.js";
import { canonicalHash, canonicalJson, type LoopStartEnvelope } from "../../src/control/protocol.js";
import * as resultRepository from "../../src/control/resultRepository.js";
import * as stopProof from "../../src/control/stopProof.js";
import { writeAccepted } from "../../src/control/store.js";
import { runControlWorker } from "../../src/control/worker.js";
import * as loop from "../../src/controller/runLoop.js";
import { parseCodexConfig } from "../../src/runtime/codex/protocol.js";
import { codexFixture } from "../runtime/codex/fixture.js";
import { sealCodex } from "./agentsFixture.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  return { release, waiting };
}

async function setup() {
  const f = await codexFixture();
  roots.push(f.dir);
  const sealed = await sealCodex(parseCodexConfig(f.config));
  const grant = { tokens: 1_000, activeMs: 20_000, attempts: 1, sessions: 1 };
  const envelope: LoopStartEnvelope = {
    protocol: 3,
    claim: { groupId: "group-1", workItemId: "work-1", taskId: "task-1", runId: "run-1", generation: 1, graphVersion: 1,
      targetVersion: 1, commandId: "command-1", configHash: sealed.configHash, agent: sealed.selection, grant: { work: grant, handoff: grant }, ownerToken: "owner-1" },
    contractHash: canonicalHash(f.contract), inputCheckpoint: null,
    work: { kind: "loop", contract: f.contract, targetRepo: f.repo, base: "HEAD", sourceDir: f.dir },
  };
  const control = join(f.dir, "control");
  await ensurePrivateDirectory(f.dir, control);
  await atomicReplacePrivateFile(f.dir, join(control, "config.json"), Buffer.from(canonicalJson(sealed.config)));
  await atomicReplacePrivateFile(f.dir, join(control, "envelope.json"), Buffer.from(canonicalJson(envelope)));
  await writeAccepted(f.dir, { protocol: 1, envelopeHash: canonicalHash(envelope), executionId: "execution-1", configHash: sealed.configHash,
    generation: 1, acceptedAt: new Date().toISOString(), launch: "intended", worker: null });
  return f;
}

const args = (dir: string) => ["--source-dir", dir, "--execution-id", "execution-1", "--nonce", "nonce-1"];

it("does not write phase usage after source loss during a completed-phase write", async () => {
  const f = await setup();
  const counted = barrier(), finishCount = barrier();
  const actual = stopProof.recordCompletedPhase;
  vi.spyOn(stopProof, "recordCompletedPhase").mockImplementation(async (source) => {
    await actual(source);
    counted.release();
    await finishCount.waiting;
  });
  vi.spyOn(loop, "runLoop").mockImplementation(async (_contract, _run, _adapter, hooks) => {
    await hooks!.onPhaseSettled!({ phase: "plan", attempt: 1, elapsedMs: 1, tokenUsage: 5, usageEvidence: undefined, completedWithResult: true });
    return f.context.state;
  });
  let observedLoss = false;
  const outcome = runControlWorker(args(f.dir), { onSourceGone: () => { observedLoss = true; } }).then(() => null, (error: unknown) => error);
  try {
    await counted.waiting;
    const original = `${f.dir}.original`;
    await rename(f.dir, original);
    roots.push(original);
    expect(JSON.parse(await readFile(join(original, "control", "phases-completed.json"), "utf8"))).toEqual({ count: 1 });
    await mkdir(f.dir, { mode: 0o700 });
    await mkdir(join(f.dir, "control"), { mode: 0o700 });
    await writeFile(join(f.dir, "replacement"), "foreign\n");
    await expect.poll(() => observedLoss, { timeout: 5_000 }).toBe(true);
    finishCount.release();
    expect(await outcome).toMatchObject({ message: "control-source-dir-gone" });
    expect(await readdir(join(f.dir, "control"))).toEqual([]);
    expect(await readFile(join(f.dir, "replacement"), "utf8")).toBe("foreign\n");
  } finally {
    finishCount.release();
    await outcome;
  }
}, 20_000);

it("keeps terminal failure when an expired registration handoff arrives after the final request read", async () => {
  const f = await setup();
  const observerReading = barrier(), finishObserver = barrier(), registrationReading = barrier(), finishRegistration = barrier();
  const original = handoff.readHandoffRequestOptional;
  let calls = 0;
  vi.spyOn(handoff, "readHandoffRequestOptional").mockImplementation(async (dir) => {
    const n = ++calls;
    if (n === 2) { observerReading.release(); await finishObserver.waiting; }
    if (n === 3) {
      registrationReading.release();
      await finishRegistration.waiting;
      return { protocol: 1, requestId: "late", runId: "run-1", generation: 1, reason: "shutdown", deadlineAt: "2000-01-01T00:00:00Z" };
    }
    return original(dir);
  });
  let registration: Promise<unknown> | undefined;
  vi.spyOn(resultRepository, "materializeResultRepository").mockImplementation(async () => {
    finishRegistration.release();
    expect(await registration).toMatchObject({ message: "control-handoff-latched-before-prompt" });
    return f.repo;
  });
  vi.spyOn(loop, "runLoop").mockImplementation(async (_contract, _run, _adapter, hooks) => {
    await observerReading.waiting;
    registration = hooks!.onProcessRegistered!({ pid: process.pid, pgid: process.pid, startedAt: new Date().toISOString(), phase: "plan" })
      .then(() => null, (error: unknown) => error);
    await registrationReading.waiting;
    finishObserver.release();
    const terminal = { ...f.context.state, status: "failed" as const };
    await hooks!.onRunSettledBeforeLeaseRelease!(terminal);
    return terminal;
  });
  try {
    await runControlWorker(args(f.dir));
    const candidate = JSON.parse(await readFile(join(f.dir, "control", "candidate.json"), "utf8"));
    expect(candidate).toMatchObject({ result: "failed", terminalOutcome: "failed" });
  } finally {
    finishObserver.release();
    finishRegistration.release();
    await registration;
  }
}, 20_000);

it("reports source loss without claiming when the initial root is missing", async () => {
  const f = await setup();
  let losses = 0;
  await expect(runControlWorker(args(join(f.dir, "missing")), { onSourceGone: () => { losses += 1; } })).rejects.toThrow("control-source-dir-gone");
  expect(losses).toBe(1);
  await expect(readdir(join(f.dir, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
}, 20_000);
