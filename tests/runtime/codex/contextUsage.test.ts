import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexLiveObserver } from "../../../src/runtime/codex/liveUsage.js";

// Orca #644 round eight (Orca spec 2026-12-09 §2.2, §2.4 K-C3, §4 finding 11): codex's context occupancy is the latest
// request's last_token_usage.input_tokens, which already holds cached_input_tokens (measured on 4742 real rows: total ==
// input + output, cached <= input). total_token_usage is the call's cumulative spend, not what fills the window: reading it
// would hand a worker off for having worked long, not for having a full context.
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const tokenCount = (last: number, cached: number, total: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
  last_token_usage: { input_tokens: last, cached_input_tokens: cached, output_tokens: 345, total_tokens: last + 345 },
  total_token_usage: { input_tokens: total - 345, cached_input_tokens: cached, output_tokens: 345, total_tokens: total } } } });

describe("codex context usage (Orca #644 round eight)", () => {
  it("K-C3: reads last_token_usage.input_tokens, not the cumulative total", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-codex-context-"))); dirs.push(dir);
    const id = "01a232bc-c3dd-7412-8c87-4242ca68d61c";
    const home = join(dir, "home"), runDir = join(dir, "run"), evidence = join(runDir, "codex", "1", "execute", "call-abc123");
    await mkdir(join(home, "sessions"), { recursive: true }); await mkdir(evidence, { recursive: true });
    await writeFile(join(home, "sessions", `rollout-x-${id}.jsonl`), `${tokenCount(26349, 4480, 52000)}\n`);
    const observer = new CodexLiveObserver(home, ["true"], {}, evidence, { runId: "run-1", attempt: 1, phase: "execute" });
    observer.started({ type: "thread.started", thread_id: id });
    await observer.finish();
    const file = JSON.parse(await readFile(join(runDir, "context-usage", "codex.1.execute.call-abc123.json"), "utf8"));
    expect(file).toMatchObject({ schema: "ccloop-context-usage-v1", callId: "call-abc123", contextTokens: 26349, peak: 26349, revision: 1 });
  });
});
