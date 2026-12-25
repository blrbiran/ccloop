// Tester #439: on a loaded machine a bare `node` child took 1735 ms to spawn and write its first receipt -- 87% of the
// 2000 ms the launcher waited. Nothing let a machine or a caller raise that, and Orca never could: ccloop's own
// `control accept` dispatch (command.ts acceptStart) passes no receiptTimeoutMs, so the default was the only value in
// production. CCLOOP_WORKER_RECEIPT_TIMEOUT_MS makes it settable without changing any existing behaviour: unset, the
// 2000 ms default stands.
// *** ERRATUM (Orca session c0a392e9, 2026-12-25): "unset, the 2000 ms default stands" no longer holds. Ruling: the owner,
// asked by name about this criterion on 2026-12-25 (question dialog, Orca session c0a392e9), approved raising the default
// from 2 s to 10 s, the value Orca already passed. Both criteria below are rewritten whole for it: an unset or unusable
// value gives 10 s, a worker slower than the old default is claimed with nothing set, and the variable still decides. ***
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile, chmod, realpath, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchWorker, workerReceiptTimeoutMs } from "../../src/control/workerLauncher.js";
import { writeAccepted, readAccepted } from "../../src/control/store.js";

const disposers: Array<() => void> = [];
afterEach(() => { while (disposers.length) disposers.pop()!(); });

/** A worker that writes its receipt only after `delayMs`, so the launcher's wait is what is under test. */
async function slowWorker(dir: string, delayMs: number): Promise<string> {
  const path = join(dir, "slow-worker.mjs");
  await writeFile(path, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    // launchWorker passes --source-dir / --execution-id / --nonce (workerLauncher.ts launchWorker).
    "const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];",
    "const sourceDir = arg('--source-dir');",
    "const nonce = arg('--nonce');",
    `await new Promise((r) => setTimeout(r, ${delayMs}));`,
    "const file = sourceDir + '/control/accepted.json';",
    "const record = JSON.parse(readFileSync(file, 'utf8'));",
    "writeFileSync(file, JSON.stringify({ ...record, launch: 'claimed', worker: { pid: process.pid, startedAt: new Date().toISOString(), nonce } }));"
  ].join("\n"));
  await chmod(path, 0o755);
  return path;
}

const setTimeoutVariable = (value: string | undefined): void => {
  const previous = process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS;
  disposers.push(() => { if (previous === undefined) delete process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS; else process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS = previous; });
  if (value === undefined) delete process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS; else process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS = value;
};

/**
 * What the record says after launching a worker that takes `delayMs` to write its receipt. No receiptTimeoutMs on purpose:
 * this exercises the launcher's OWN default, which is what a caller that passes no binding value gets.
 */
async function launchAfter(delayMs: number): Promise<string> {
  // writeAccepted canonicalises its root (paths.ts), so the source directory must be the real one: on macOS
  // mkdtemp hands back /var/... which is a link to /private/var/...
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-receipt-")));
  await mkdir(join(dir, "control"), { recursive: true, mode: 0o700 });
  const worker = await slowWorker(dir, delayMs);
  const record = {
    protocol: 1 as const, envelopeHash: "a".repeat(64), executionId: `execution-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
    configHash: "b".repeat(64), generation: 1, acceptedAt: new Date().toISOString(), launch: "intended" as const, worker: null
  };
  await writeAccepted(dir, record);
  await launchWorker(record, { sourceDir: dir, workerCommand: [process.execPath, worker] });
  return (await readAccepted(dir)).launch;
}

describe("the worker receipt timeout is settable, and unset it is 10 s (#439)", () => {
  it("reads CCLOOP_WORKER_RECEIPT_TIMEOUT_MS, and falls back to 10000 ms when it is unset or unusable", () => {
    setTimeoutVariable(undefined);
    // mutation: DEFAULT_WORKER_RECEIPT_TIMEOUT_MS back to 2_000 -> red here.
    expect(workerReceiptTimeoutMs()).toBe(10_000);
    process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS = "15000";
    expect(workerReceiptTimeoutMs()).toBe(15_000);
    // an unusable value must not shorten the wait to 0 (a silent never-claimed on every launch)
    for (const bad of ["", "abc", "0", "-5", "NaN"]) {
      process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS = bad;
      expect(workerReceiptTimeoutMs()).toBe(10_000);
    }
  });

  it("claims a worker slower than the old 2 s with nothing set, and gives up earlier only when the variable says so", async () => {
    setTimeoutVariable(undefined);
    // mutation: the launcher waits 2_000 when no binding value is passed -> "unknown", red.
    expect(await launchAfter(2_600)).toBe("claimed");
    process.env.CCLOOP_WORKER_RECEIPT_TIMEOUT_MS = "300";
    // mutation: the launcher ignores the variable and waits its default -> "claimed", red.
    // 1 s, not 2.6: the launch gives up at 300 ms and leaves this worker, which must be gone within the leak guard's 3 s.
    expect(await launchAfter(1_000)).toBe("unknown");
  }, 30_000);
});
