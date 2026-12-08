import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { atomicReplacePrivateFile, ensurePrivateDirectory } from "../../src/control/paths.js";
import { canonicalHash, canonicalJson } from "../../src/control/protocol.js";
import { writeAccepted } from "../../src/control/store.js";
import { controlContract, FAKE_CODEX, sealCodex, startEnvelope } from "./agentsFixture.js";

// Orca #644 (session 2026-12-08): a worker whose run threw after the handoff-request watcher started never exited. Only
// the settle paths stopped the watcher, so after a failure its 20 ms poll kept the process alive -- and once Orca removed
// the source directory, each poll read ENOENT as "no request yet", forever. Eight such workers were found alive five days
// after the test runs that started them, each at ~0.5% CPU. A worker that has failed must exit, so its owner sees it gone.
const WORKER = resolve("src/control/worker.ts");

async function failingWorkerSource(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-worker-exit-")));
  await mkdir(join(dir, "input"));
  const sealed = await sealCodex({
    command: [process.execPath, FAKE_CODEX, "integration", join(dir, "codex-marker")],
    model: "fixture", budgetMode: "soft", sandbox: "workspace-write", timeoutMs: 1_000, killGraceMs: 100,
  });
  const envelope = startEnvelope({ sourceDir: dir, targetRepo: dir, contract: controlContract(dir), agent: sealed.selection, configHash: sealed.configHash });
  const controlDir = join(dir, "control");
  await ensurePrivateDirectory(dir, controlDir);
  await atomicReplacePrivateFile(dir, join(controlDir, "config.json"), Buffer.from(canonicalJson(sealed.config)));
  await atomicReplacePrivateFile(dir, join(controlDir, "envelope.json"), Buffer.from(canonicalJson(envelope)));
  await writeAccepted(dir, {
    protocol: 1, envelopeHash: canonicalHash(envelope), executionId: "execution-1", configHash: sealed.configHash,
    generation: 1, acceptedAt: new Date().toISOString(), launch: "intended", worker: null,
  });
  // The run directory is a file: the loop fails on its first write, after the watcher has started.
  await writeFile(join(dir, "run"), "not a directory\n");
  return dir;
}

function runWorker(dir: string, withinMs: number): Promise<{ exited: boolean; code: number | null }> {
  const child = spawn(process.execPath, ["--import", "tsx", WORKER, "--source-dir", dir, "--execution-id", "execution-1", "--nonce", "nonce-1"],
    { stdio: "ignore", env: { ...process.env, NODE_ENV: "production" } });
  return new Promise((done) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); done({ exited: false, code: null }); }, withinMs);
    child.once("exit", (code) => { clearTimeout(timer); done({ exited: true, code }); });
  });
}

describe("a failed worker exits (Orca #644, leaked workers)", { timeout: 60_000 }, () => {
  it("exits with 1 and its error recorded when the run throws after the watcher started", async () => {
    const dir = await failingWorkerSource();
    try {
      // mutation: drop the watcher stop on the failure path -> the worker is still polling at the deadline, red
      const outcome = await runWorker(dir, 20_000);
      expect(outcome).toEqual({ exited: true, code: 1 });
      // The failure is the loop's own (its run directory is a file), so the watcher had started; not an earlier refusal.
      const recorded = JSON.parse(await readFile(join(dir, "control", "worker-error.json"), "utf8")) as { message: string };
      expect(recorded.message).toMatch(/ENOTDIR|EEXIST|not a directory/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
