import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acceptStart } from "../../src/control/accept.js";
import { buildHandoffPacket, persistHandoffCandidate } from "../../src/control/handoff.js";
import { canonicalHash, parseControlRequest } from "../../src/control/protocol.js";
import { claimAcceptedWorker, markAcceptedUnknown, sealAcceptedWorker, writeAccepted, type AcceptedRecordV1 } from "../../src/control/store.js";
import { appendUsageObservation } from "../../src/control/usage.js";
import { readProcessStartedAt } from "../../src/control/workerLauncher.js";
import type { OwnerRecord } from "../../src/runtime/types.js";
import type { RunState } from "../../src/state/types.js";
import { controlContract, FIXTURE_SELECTION, startEnvelope } from "./agentsFixture.js";
import { savedRecoveryFixture } from "./savedRecoveryFixture.js";

const candidateCli = resolve("dist/cli.js");
const legacyCli = process.env.CCLOOP_STORAGE_FORMAT_LEGACY_CLI;
const roots: string[] = [];
const at = "2026-12-05T00:00:00.000Z";
const zero = { tokens: 0, activeMs: 0, attempts: 0, sessions: 0 };
const terminalState = {
  status: "failed", currentAttempt: 0, attemptsUsed: 0, lastTransitionAt: at, waitingOnHuman: false,
  stopReason: "fixture failed before any provider call", recentFailures: [],
  budgetSnapshot: { attemptsRemaining: 1, timeRemainingMs: 1000, tokenBudgetRemaining: 0, tokenRemainingStatus: "known" },
} satisfies RunState;

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function privateRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ccloop-storage-format-")));
  roots.push(root);
  return root;
}

async function cliContext(root: string) {
  const home = join(root, "home"), cache = join(root, "cache");
  await mkdir(home, { mode: 0o700 });
  await mkdir(cache, { mode: 0o700 });
  const agents = join(root, "agents.json");
  // These methods only check the table's path. An empty table cannot launch a provider even if one is requested.
  await writeFile(agents, '{"schema":"ccloop-agents-table-v1","installations":{}}\n', { mode: 0o600 });
  return (method: string, body: unknown, cli = candidateCli) => {
    const result = spawnSync(process.execPath, [cli, "control", method, "--agents", agents], {
      cwd: root,
      env: { HOME: home, TMPDIR: tmpdir(), CCLOOP_CACHE_DIR: cache, XDG_CACHE_HOME: cache, PATH: process.env.PATH },
      input: JSON.stringify(body), timeout: 10_000,
    });
    if (result.error) throw result.error;
    return { code: result.status, stdout: result.stdout, stderr: result.stderr.toString("utf8") };
  };
}

function authority(input: ReturnType<typeof startEnvelope>): AcceptedRecordV1 {
  return {
    protocol: 1, envelopeHash: canonicalHash(input), executionId: "execution-1",
    configHash: input.claim.configHash, generation: input.claim.generation, acceptedAt: at,
    launch: "intended", worker: null,
  };
}

async function put(path: string, value: unknown) {
  await writeFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

async function fixture() {
  const root = await privateRoot();
  const source = join(root, "source"), control = join(source, "control"), run = join(source, "run");
  await mkdir(source, { mode: 0o700 });
  const envelope = startEnvelope({ sourceDir: source, targetRepo: root, contract: controlContract(root), agent: FIXTURE_SELECTION, configHash: "a".repeat(64) });
  envelope.contractHash = canonicalHash(envelope.work.contract);
  const input = parseControlRequest("inspect", envelope) as typeof envelope;
  const rpc = await cliContext(root);
  return { source, control, run, input, record: authority(input), accepted: join(control, "accepted.json"), rpc };
}

async function usage(source: string, input: ReturnType<typeof startEnvelope>) {
  for (const threadTotalTokens of [0, null]) {
    const observationId = `observation-${threadTotalTokens}`;
    await appendUsageObservation(source, {
      runId: input.claim.runId, generation: input.claim.generation, bucket: "work", observationId,
      threadTotalTokens, elapsedMs: 0, attempts: 0, sessions: 0, evidence: { observationId },
    });
  }
}

async function activeFixture() {
  const f = await fixture();
  const startedAt = await readProcessStartedAt(process.pid);
  if (startedAt === null) throw new Error("fixture process start unavailable");
  const record = { ...f.record, launch: "claimed" as const, worker: { startedAt, pid: process.pid, nonce: "active-fixture" } };
  await mkdir(f.control, { mode: 0o700 });
  await put(f.accepted, record);
  await usage(f.source, f.input);
  return { ...f, record };
}

async function snapshot(dir: string): Promise<unknown> {
  return Promise.all((await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)).map(async (entry) => {
    const path = join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? await snapshot(path) : await readFile(path)];
  }));
}

function refuse(code: number, reason: string) {
  return { code, stdout: Buffer.alloc(0), stderr: `${reason}\n` };
}

async function stoppedFixture() {
  const f = await fixture();
  await mkdir(f.control, { mode: 0o700 });
  await mkdir(f.run, { mode: 0o700 });
  await put(join(f.control, "processes.json"), []);
  await put(join(f.run, "owner-record.json"), { leaseAffirmedAt: null });
  await put(join(f.run, "loop-state.json"), terminalState);
  await usage(f.source, f.input);
  const built = await buildHandoffPacket(f.input, null, terminalState, 2, "failed");
  await persistHandoffCandidate(f.input, null, terminalState, built, { result: "failed", usageHighWater: 2 });
  // A deliberately stale process identity from the current PID is classified as lost without signaling any process.
  const record = { ...f.record, launch: "sealed" as const, worker: { pid: process.pid, startedAt: at, nonce: "stopped-fixture" } };
  return { ...f, record };
}

for (const method of ["inspect", "collect"] as const) {
  const bodyFor = (input: ReturnType<typeof startEnvelope>, afterSeq = 0) => method === "inspect" ? input : { input, afterSeq };

  describe(`built control ${method} storage format`, () => {
    it("keeps active untagged, explicit legacy and exact absence responses", async () => {
      const absent = await fixture();
      const absentResult = absent.rpc(method, bodyFor(absent.input));
      expect(absentResult).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(absentResult.stdout.toString())).toEqual(method === "inspect" ? { kind: "absent" } : { events: [], candidate: null, terminal: null, progress: null });

      const f = await activeFixture();
      const body = bodyFor(f.input);
      const legacy = f.rpc(method, body);
      expect(legacy).toMatchObject({ code: 0, stderr: "" });
      if (method === "inspect") {
        expect(JSON.parse(legacy.stdout.toString())).toEqual({ kind: "accepted", executionId: f.record.executionId, configHash: f.record.configHash });
      } else {
        expect(JSON.parse(legacy.stdout.toString())).toMatchObject({ events: [{ eventSeq: 1, cumulative: zero }, { eventSeq: 2, cumulative: null }], candidate: null, terminal: null, progress: null });
      }
      const cursor = bodyFor(f.input, 1);
      const afterFirst = method === "collect" ? f.rpc(method, cursor) : legacy;
      if (method === "collect") {
        expect(afterFirst).toMatchObject({ code: 0, stderr: "" });
        expect(JSON.parse(afterFirst.stdout.toString()).events).toMatchObject([{ eventSeq: 2, cumulative: null }]);
      }
      await put(f.accepted, { ...f.record, storageFormat: "json-v1" });
      expect(f.rpc(method, body)).toEqual(legacy);
      expect(f.rpc(method, cursor)).toEqual(afterFirst);
    });

    it.runIf(legacyCli !== undefined)("matches the exact legacy pin's successful bytes and observes its tagged refusal", async () => {
      const pin = legacyCli!;
      const info = JSON.parse(await readFile(join(dirname(pin), "build-info.json"), "utf8"));
      expect(info.commit).toBe("81ab130f7339e2643a43659147009a726edfd1d6");
      const absent = await fixture();
      const absentBody = bodyFor(absent.input);
      const oldAbsent = absent.rpc(method, absentBody, pin);
      expect(oldAbsent).toMatchObject({ code: 0, stderr: "" });
      expect(absent.rpc(method, absentBody)).toEqual(oldAbsent);

      const f = await activeFixture();
      const body = bodyFor(f.input);
      const old = f.rpc(method, body, pin);
      expect(old).toMatchObject({ code: 0, stderr: "" });
      expect(f.rpc(method, body)).toEqual(old);
      await put(f.accepted, { ...f.record, storageFormat: "json-v1" });
      expect(f.rpc(method, body, pin)).toEqual(refuse(1, "control-accepted-invalid"));
      expect(f.rpc(method, body)).toEqual(old);
    });

    it.each(["readable", "missing", "damaged"])("refuses a future format before %s replay data and leaves the source byte-identical", async (data) => {
      const f = data === "missing" ? await fixture() : await stoppedFixture();
      if (data === "missing") await mkdir(f.control, { mode: 0o700 });
      if (data === "damaged") await writeFile(join(f.control, "usage.json"), "{");
      await put(f.accepted, { ...f.record, storageFormat: "future-v1" });
      const before = await snapshot(f.source);
      expect(f.rpc(method, bodyFor(f.input))).toEqual(refuse(2, "control-storage-format-unsupported"));
      expect(await snapshot(f.source)).toEqual(before);
      if (data === "readable") {
        // The same source can write a proof once its selection is supported.
        await put(f.accepted, { ...f.record, storageFormat: "json-v1" });
        const accepted = f.rpc(method, bodyFor(f.input));
        expect(accepted).toMatchObject({ code: 0, stderr: "" });
        const response = JSON.parse(accepted.stdout.toString());
        const proof = method === "inspect" ? response.proof : response.candidate.stopProof;
        expect(proof).toMatchObject({ executionId: f.record.executionId, isolated: true });
        const retained = await readFile(join(f.control, "evidence", `${proof.source.artifactId}.bin`));
        expect(JSON.parse(retained.toString())).toMatchObject({ isolated: true });
      }
    });

    it.each([null, 42, {}, "", "JSON-v1", "1format", "a_b", " json-v1", "json-v1\n", "json\nv1", "a".repeat(65)])(
      "refuses malformed tag %j with a named error", async (storageFormat) => {
        const f = await fixture();
        await mkdir(f.control, { mode: 0o700 });
        await put(f.accepted, { ...f.record, storageFormat });
        expect(f.rpc(method, bodyFor(f.input))).toEqual(refuse(2, "control-storage-format-invalid"));
      },
    );

    it.each(["a", "a".repeat(64)])("classifies well-formed unknown tag %j as unsupported", async (storageFormat) => {
      const f = await fixture();
      await mkdir(f.control, { mode: 0o700 });
      await put(f.accepted, { ...f.record, storageFormat });
      expect(f.rpc(method, bodyFor(f.input))).toEqual(refuse(2, "control-storage-format-unsupported"));
    });

    it.each([{ executionId: "../bad" }, { unrelated: true }])("keeps strict authority validation ahead of its format tag with %j", async (overrides) => {
      const f = await fixture();
      await mkdir(f.control, { mode: 0o700 });
      await put(f.accepted, { ...f.record, storageFormat: "future-v1", ...overrides });
      expect(f.rpc(method, bodyFor(f.input))).toEqual(refuse(1, "control-accepted-invalid"));
    });

    it("preserves malformed JSON and symlink path errors instead of treating them as absence", async () => {
      const f = await fixture();
      await mkdir(f.control, { mode: 0o700 });
      await writeFile(f.accepted, "{", { mode: 0o600 });
      expect(f.rpc(method, bodyFor(f.input))).toEqual(refuse(1, "control-accepted-invalid"));
      await rm(f.accepted);
      const target = join(f.control, "not-authority.json");
      await put(target, { ...f.record, storageFormat: "future-v1" });
      await symlink(target, f.accepted);
      expect(f.rpc(method, bodyFor(f.input))).toEqual(refuse(1, "control-path-invalid"));
    });
  });
}

describe("accepted format across lock-held rewrites", () => {
  it.each([{}, { storageFormat: "json-v1" as const }])("keeps the accepted bytes and format presence through unknown, relaunch, claim and seal with %j", async (tag) => {
    const f = await fixture();
    await mkdir(f.control, { mode: 0o700 });
    const record = { ...f.record, ...tag };
    await put(f.accepted, record);
    const bytes = () => readFile(f.accepted, "utf8");
    const expectRecord = async (expected: AcceptedRecordV1) => expect(await bytes()).toBe(`${JSON.stringify(expected)}\n`);

    await markAcceptedUnknown(f.source, record.executionId);
    await expectRecord({ ...record, launch: "unknown" });
    // A missing worker executable exercises the real relaunch and receipt handling without running a provider.
    await expect(acceptStart(f.input, { agentsTablePath: join(f.source, "unused.json"), workerCommand: [join(f.source, "no-worker")] })).resolves.toEqual({ kind: "unknown", launch: "never-claimed" });
    const executionId = JSON.parse(await bytes()).executionId;
    expect(executionId).toMatch(/^execution-[a-f0-9-]+$/);
    expect(executionId).not.toBe(record.executionId);
    await expectRecord({ ...record, executionId, launch: "unknown" });

    const worker = { pid: process.pid, startedAt: at, nonce: "receipt-fixture" };
    await put(f.accepted, record);
    expect(await claimAcceptedWorker(f.source, { executionId: record.executionId, ...worker })).toBe(true);
    await expectRecord({ ...record, launch: "claimed", worker });
    await sealAcceptedWorker(f.source, record.executionId, worker.nonce);
    await expectRecord({ ...record, launch: "sealed", worker });
  });

  it("refuses an unsupported record under a worker claim lock without persisting anything", async () => {
    const f = await fixture();
    await mkdir(f.control, { mode: 0o700 });
    await put(f.accepted, { ...f.record, storageFormat: "future-v1" });
    const before = await snapshot(f.source);
    await expect(claimAcceptedWorker(f.source, { executionId: f.record.executionId, pid: process.pid, startedAt: at, nonce: "receipt-fixture" }))
      .rejects.toMatchObject({ code: "control-storage-format-unsupported" });
    expect(await snapshot(f.source)).toEqual(before);
  });

  it("keeps the explicit legacy tag when the lost-worker settler seals a claimed worker", async () => {
    const f = await stoppedFixture();
    await rm(join(f.run, "owner-record.json"));
    const worker = f.record.worker;
    const owner: OwnerRecord = {
      runId: f.input.claim.runId, logicalSessionId: "lost-fixture", currentOwnerEpoch: 1,
      currentProcessInstanceId: `pid:${worker.pid}:${Date.parse(worker.startedAt)}`, lastAffirmedAt: at,
      ownerStatus: "current", supersededByEpoch: null, leaseAffirmedAt: at,
    };
    await put(join(f.run, "owner-record.json"), owner);
    const record = { ...f.record, launch: "claimed", storageFormat: "json-v1" };
    await put(f.accepted, { ...record, storageFormat: "future-v1" });
    const before = await snapshot(f.source);
    expect(f.rpc("settle-lost-worker", { input: f.input })).toEqual(refuse(2, "control-storage-format-unsupported"));
    expect(await snapshot(f.source)).toEqual(before);

    await put(f.accepted, record);
    const result = f.rpc("settle-lost-worker", { input: f.input });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout.toString()).candidate.stopProof).toMatchObject({ isolated: true });
    expect(await readFile(f.accepted, "utf8")).toBe(`${JSON.stringify({ ...record, launch: "sealed" })}\n`);
  });

  it("keeps the explicit legacy tag when the saved-result settler seals a claimed worker", async () => {
    const root = await privateRoot();
    const f = await savedRecoveryFixture("default", root);
    const rpc = await cliContext(root);
    await mkdir(f.runDir, { mode: 0o700 });
    const input = parseControlRequest("inspect", f.input) as typeof f.input;
    const worker = { pid: process.pid, startedAt: at, nonce: "lost-recovery-fixture" };
    const owner: OwnerRecord = {
      runId: input.claim.runId, logicalSessionId: "lost-recovery-fixture", currentOwnerEpoch: 1,
      currentProcessInstanceId: `pid:${worker.pid}:${Date.parse(worker.startedAt)}`, lastAffirmedAt: at,
      ownerStatus: "current", supersededByEpoch: null, leaseAffirmedAt: at,
    };
    const record = { ...authority(input), launch: "claimed", worker, storageFormat: "json-v1" };
    const acceptedPath = join(f.sourceDir, "control", "accepted.json");
    await put(acceptedPath, record);
    await put(join(f.sourceDir, "control", "envelope.json"), input);
    await put(join(f.sourceDir, "control", "processes.json"), []);
    await put(join(f.runDir, "owner-record.json"), owner);
    await put(join(f.runDir, "loop-state.json"), terminalState);
    await put(join(f.runDir, "saved-result-mode.json"), input);
    // Reconcile an already published terminal candidate, without creating a worktree or running a verifier.
    await usage(f.sourceDir, input);
    const built = await buildHandoffPacket(input, null, terminalState, 2, "failed");
    await persistHandoffCandidate(input, null, terminalState, built, { result: "failed", usageHighWater: 2 });

    await put(acceptedPath, { ...record, storageFormat: "future-v1" });
    const before = await snapshot(f.sourceDir);
    expect(rpc("settle-saved-result", { input })).toEqual(refuse(2, "control-storage-format-unsupported"));
    expect(await snapshot(f.sourceDir)).toEqual(before);

    await put(acceptedPath, record);
    const result = rpc("settle-saved-result", { input });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout.toString()).settlement.disposition).toBe("terminal");
    expect(await readFile(acceptedPath, "utf8")).toBe(`${JSON.stringify({ ...record, launch: "sealed" })}\n`);
  });

  it("keeps the write schema closed over the supported format", async () => {
    const f = await fixture();
    const unsupported = JSON.parse(JSON.stringify({ ...f.record, storageFormat: "future-v1" })) as AcceptedRecordV1;
    await expect(writeAccepted(f.source, unsupported)).rejects.toThrow();
    await expect(lstat(f.control)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
