import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectExecution } from "../../src/control/collect.js";
import { collectionSchema, runControlCommand } from "../../src/control/command.js";
import { canonicalHash, type LoopStartEnvelope } from "../../src/control/protocol.js";
import { createContract } from "../controller/optionalFixture.js";
import { FIXTURE_SELECTION } from "./agentsFixture.js";

// Orca #644 round eight (Orca spec 2026-12-09 §2.4 K-C5, §4 finding 8): collect is how Orca learns a worker's context
// occupancy, when the envelope asks for it (work.contextUsage "v1"). It reports the newest call's reading as `current` (Orca hands off on the current call only: an earlier call's
// context is gone) and the run's peak; absent when no call left a reading, so a run without it reads byte for byte as before.
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ccloop-collect-context-"))); roots.push(root);
  await mkdir(join(root, "input"));
  const contract = createContract(root, ["true"], 1);
  const amount = { tokens: 1, activeMs: 1, attempts: 1, sessions: 1 };
  const envelope = {
    protocol: 3, claim: { groupId: "group-1", workItemId: "work-1", taskId: "task-1", runId: "run-1", generation: 1, graphVersion: 1, targetVersion: 1, commandId: "command-1", configHash: "c".repeat(64), agent: FIXTURE_SELECTION, grant: { work: amount, handoff: amount }, ownerToken: "owner-1" },
    contractHash: canonicalHash(contract), inputCheckpoint: null, work: { kind: "loop", contract, targetRepo: root, base: "main", sourceDir: root, contextUsage: "v1" },
  } as LoopStartEnvelope;
  const run = join(root, "run");
  await mkdir(join(run, "context-usage"), { recursive: true, mode: 0o700 });
  await writeFile(join(run, "loop-state.json"), JSON.stringify({ status: "executing", currentAttempt: 1, attemptsUsed: 1, lastTransitionAt: "2026-10-24T00:00:00.000Z", waitingOnHuman: false, stopReason: null,
    budgetSnapshot: { attemptsRemaining: 0, timeRemainingMs: 1_000, tokenBudgetRemaining: 1 }, recentFailures: [] }));
  const reading = async (name: string, body: Record<string, unknown> | string) =>
    writeFile(join(run, "context-usage", name), typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
  return { root, run, envelope, reading };
}
const doc = (callId: string, contextTokens: number, peak: number, revision: number, observedAt: string) =>
  ({ schema: "ccloop-context-usage-v1", callId, contextTokens, peak, revision, measure: "ccloop-context-usage-v1", observedAt });

describe("collect reports the run's context usage (Orca #644 round eight)", () => {
  it("K-C5: absent when no call left a reading", async () => {
    const w = await world();
    expect(Object.hasOwn(await collectExecution(w.envelope, 0), "contextUsage")).toBe(false);
  });

  it("K-C5: current is the newest call's reading, runPeak the largest peak over every call; it passes the strict collect schema", async () => {
    const w = await world();
    await w.reading("claude.1.execute.call-aaaaaa.json", doc("call-aaaaaa", 90_000, 120_000, 4, "2026-12-09T10:00:00.000Z"));
    await w.reading("claude.1.verify.call-bbbbbb.json", doc("call-bbbbbb", 30_000, 30_000, 1, "2026-12-09T10:05:00.000Z"));
    const expected = { current: { callId: "call-bbbbbb", attempt: 1, phase: "verify", contextTokens: 30_000, peak: 30_000, revision: 1, observedAt: "2026-12-09T10:05:00.000Z" },
      runPeak: 120_000, measure: "ccloop-context-usage-v1" };
    expect((await collectExecution(w.envelope, 0)).contextUsage).toEqual(expected);
    const answer = await runControlCommand(["collect", "--agents", join(w.root, "absent-agents.json")], JSON.stringify({ input: w.envelope, afterSeq: 0 }));
    expect(answer.code, answer.stderr).toBe(0);
    expect(JSON.parse(answer.stdout).contextUsage).toEqual(expected);
  });

  it("K-C5: absent when the envelope did not ask for it, even with a reading on disk (a caller that never asked sees no new key)", async () => {
    const w = await world();
    await w.reading("claude.1.execute.call-aaaaaa.json", doc("call-aaaaaa", 9, 9, 1, "2026-12-09T10:00:00.000Z"));
    const { contextUsage: _asked, ...work } = w.envelope.work as typeof w.envelope.work & { contextUsage?: string };
    expect(Object.hasOwn(await collectExecution({ ...w.envelope, work } as LoopStartEnvelope, 0), "contextUsage")).toBe(false);
  });

  it("skips a malformed, misnamed or linked reading rather than failing collect", async () => {
    const w = await world();
    await w.reading("claude.1.execute.call-aaaaaa.json", "not json");
    await w.reading("claude.1.execute.call-bbbbbb.json", doc("call-other", 5, 5, 1, "2026-12-09T10:00:00.000Z"));
    await w.reading("notes.json", doc("call-cccccc", 5, 5, 1, "2026-12-09T10:00:00.000Z"));
    await writeFile(join(w.root, "outside.json"), JSON.stringify(doc("call-dddddd", 7, 7, 1, "2026-12-09T10:00:00.000Z")));
    await symlink(join(w.root, "outside.json"), join(w.run, "context-usage", "omp.1.plan.call-dddddd.json"));
    expect(Object.hasOwn(await collectExecution(w.envelope, 0), "contextUsage")).toBe(false);
  });

  it("K-C5: the strict collect schema refuses an extra key in it", async () => {
    const w = await world();
    await w.reading("omp.1.execute.call-aaaaaa.json", doc("call-aaaaaa", 9, 9, 1, "2026-12-09T10:00:00.000Z"));
    const collected = await collectExecution(w.envelope, 0);
    expect(collectionSchema.safeParse(collected).success).toBe(true);
    const extra = { ...collected, contextUsage: { ...collected.contextUsage!, current: { ...collected.contextUsage!.current, tokens: 9 } } };
    expect(collectionSchema.safeParse(extra).success).toBe(false);
  });
});
