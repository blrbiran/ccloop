import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContextUsageWriter } from "../../../src/runtime/contextUsage.js";
import { ompContextTokens } from "../../../src/runtime/omp/runOmpPhase.js";

// Orca #644 round eight (Orca spec 2026-12-09 §2.2, §2.4 K-C4): omp's context occupancy is input + cacheRead + cacheWrite
// of the latest assistant message_end. The cache write is prompt the request sent too; leaving it out under-reports exactly
// the turn that grew the context.
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const end = (input: number, cacheRead: number, cacheWrite: number, role = "assistant") => ({ type: "message_end", message: { role,
  usage: { input, output: 10, cacheRead, cacheWrite, totalTokens: input + 10 + cacheRead + cacheWrite } } });

describe("omp context usage (Orca #644 round eight)", () => {
  it("K-C4: two assistant message_end rows give 20620 = 2 + 18826 + 1792; a user row is skipped", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-omp-context-"))); dirs.push(dir);
    const evidence = join(dir, "run", "omp", "1", "execute", "call-abc123");
    await mkdir(evidence, { recursive: true });
    const writer = new ContextUsageWriter(evidence);
    ompContextTokens(end(2, 9204, 9622), writer);
    ompContextTokens(end(2, 18826, 1792), writer);
    ompContextTokens(end(1, 900000, 0, "user"), writer);
    const file = JSON.parse(await readFile(join(dir, "run", "context-usage", "omp.1.execute.call-abc123.json"), "utf8"));
    expect(file).toMatchObject({ callId: "call-abc123", contextTokens: 20620, peak: 20620, revision: 2 });
  });

  it("a later smaller message (compaction) moves the reading and keeps the call's peak; a repeat adds no revision", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-omp-context-"))); dirs.push(dir);
    const evidence = join(dir, "run", "omp", "2", "verify", "call-def456");
    await mkdir(evidence, { recursive: true });
    const writer = new ContextUsageWriter(evidence);
    ompContextTokens(end(2, 18826, 1792), writer);
    ompContextTokens(end(1, 500, 0), writer);
    ompContextTokens(end(1, 500, 0), writer);
    const file = JSON.parse(await readFile(join(dir, "run", "context-usage", "omp.2.verify.call-def456.json"), "utf8"));
    expect(file).toMatchObject({ contextTokens: 501, peak: 20620, revision: 2 });
  });

  it("a write after the run directory was removed fails instead of bringing it back (a cleanup must not race the writer)", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-omp-context-"))); dirs.push(dir);
    const evidence = join(dir, "run", "omp", "1", "execute", "call-abc123");
    await mkdir(evidence, { recursive: true });
    const writer = new ContextUsageWriter(evidence);
    await rm(join(dir, "run"), { recursive: true, force: true });
    ompContextTokens(end(2, 18826, 1792), writer);
    await expect(stat(join(dir, "run"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

