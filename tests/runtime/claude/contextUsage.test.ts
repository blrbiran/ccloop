import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM script without types
import { createContextUsageWriter } from "../../../scripts/claude-stream.mjs";
import type { MaterializedAgentConfigV1 } from "../../../src/agents/types.js";
import { ClaudeAgentAdapter } from "../../../src/runtime/claude/claudeAgentAdapter.js";
import { codexFixture } from "../codex/fixture.js";

// Orca #644 round eight (Orca spec 2026-12-09-context-observation-and-handoff-delivery-design.md §2.2, §2.4 K-C1/K-C2, §4
// finding 8): Orca hands a worker off when ITS context fills, so a claude call's reading must be the main agent's latest
// request input (input + cache read + cache creation), never a subagent's (a subagent's window is its own), and a reading
// that shrinks (compaction) must move `contextTokens` while keeping `peak`, with `revision` telling Orca something changed.
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const start = (id: string, parent: string | null, usage: Record<string, unknown>) =>
  ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { id, usage } } });
const usage = (input: number, read: number, write: number) => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 1 });

async function writer() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-context-usage-"))); dirs.push(dir);
  const path = join(dir, "run", "context-usage", "claude.1.execute.call-abc123.json");
  await mkdir(join(dir, "run", "context-usage"), { recursive: true });
  return { path, w: createContextUsageWriter(path), read: async () => JSON.parse(await readFile(path, "utf8")) };
}

describe("claude context usage (Orca #644 round eight)", () => {
  it("K-C1: counts the main agent's requests only; a subagent's larger request never moves it", async () => {
    const { w, read } = await writer();
    w.observe(start("m1", null, usage(2, 9204, 9622)));        // 18828
    w.observe(start("s1", "toolu_1", usage(10, 89_990, 0)));   // 90000, subagent stream: skipped
    w.observe(start("m2", null, usage(2, 18826, 1792)));       // 20620
    expect(await read()).toMatchObject({ schema: "ccloop-context-usage-v1", callId: "call-abc123", contextTokens: 20620, peak: 20620, revision: 2,
      measure: "ccloop-context-usage-v1" });
  });

  it("K-C2: a later smaller request keeps the peak and moves the reading; a repeated message id or value adds no revision", async () => {
    const { w, read } = await writer();
    w.observe(start("m1", null, usage(2, 18826, 1792)));        // 20620
    w.observe(start("m2", null, usage(5, 3000, 0)));            // 3005 after compaction
    expect(await read()).toMatchObject({ contextTokens: 3005, peak: 20620, revision: 2 });
    w.observe(start("m2", null, usage(7, 9000, 0)));            // same message id again: counted once
    w.observe(start("m3", null, usage(5, 3000, 0)));            // same value as the last: no change
    expect(await read()).toMatchObject({ contextTokens: 3005, peak: 20620, revision: 2 });
  });

  it("skips a usage that reports several iterations (no per-request split)", async () => {
    const { w, path } = await writer();
    w.observe(start("m1", null, { ...usage(2, 5, 5), iterations: [{}, {}] }));
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

const fakeCli = fileURLToPath(new URL("../../fixtures/fake-claude-cli.mjs", import.meta.url));

describe("ClaudeAgentAdapter writes a phase's context usage beside its evidence (Orca #644 round eight)", () => {
  it("a plan call leaves run/context-usage/claude.1.plan.<call>.json with the fake's 2 + 1000 + 100", async () => {
    const f = await codexFixture("unused"); dirs.push(f.dir);
    const config: MaterializedAgentConfigV1 = {
      schema: "ccloop-agent-config-v1", kind: "claude",
      installation: { kind: "claude", command: [process.execPath, fakeCli, "ok", join(f.dir, "claude-marker.json")], version: "9.9.9-fake", configDir: null, timeoutMs: 20_000, killGraceMs: 300 },
      selection: { agent: "claude", model: "claude-opus-5-5", contextWindow: "agent-default" },
    };
    await new ClaudeAgentAdapter(config).plan(f.context);
    const [call] = await readdir(join(f.context.runDir, "claude", "1", "plan"));
    const dir = join(f.context.runDir, "context-usage");
    expect(await readdir(dir)).toEqual([`claude.1.plan.${call}.json`]);
    expect(JSON.parse(await readFile(join(dir, `claude.1.plan.${call}.json`), "utf8"))).toMatchObject({ callId: call, contextTokens: 1102, peak: 1102, revision: 1 });
  }, 20_000);

  it("a single call writes none: Orca reads context only for a loop's worker phases", async () => {
    const f = await codexFixture("unused"); dirs.push(f.dir);
    const config: MaterializedAgentConfigV1 = {
      schema: "ccloop-agent-config-v1", kind: "claude",
      installation: { kind: "claude", command: [process.execPath, fakeCli, "ok", join(f.dir, "claude-marker.json")], version: "9.9.9-fake", configDir: null, timeoutMs: 20_000, killGraceMs: 300 },
      selection: { agent: "claude", model: "claude-opus-5-5", contextWindow: "agent-default" },
    };
    const cwd = join(f.dir, "cwd"); await mkdir(cwd);
    await new ClaudeAgentAdapter(config).singleCall({ prompt: "Estimate.", responseSchema: { type: "object" }, maxOutputTokens: 2048, cwd, runDir: f.context.runDir, timeoutMs: 20_000,
      onProcessRegistered: async () => {} }).catch(() => null);
    const [call] = await readdir(join(f.context.runDir, "claude", "1", "single-call"));
    expect(call).toMatch(/^call-/);
    // The fake streamed a message_start (its transcript has one), so only the adapter's single-call guard keeps the file away.
    expect(await readFile(join(f.context.runDir, "claude", "1", "single-call", call!, "transcript.jsonl"), "utf8")).toContain("message_start");
    await expect(readdir(join(f.context.runDir, "context-usage"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);
});

