import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STEADY_POLL_MS } from "../../src/control/steadyPoll.js";
import { CodexLiveObserver } from "../../src/runtime/codex/liveUsage.js";

// Orca #644: a run's steady polls wait on a person or on Orca, so they must not spin. At 20/50/50 ms the three cost ~3% of
// a core per live run doing nothing (docs/research/2026-12-08-worker-idle-cpu.mts, -poller-cpu.mts).
describe("a run's steady polls do not spin (Orca #644)", () => {
  it("the shared interval stays at human scale", () => {
    // mutation: STEADY_POLL_MS = 20 -> red
    expect(STEADY_POLL_MS).toBeGreaterThanOrEqual(200);
  });

  it("codex's live-usage observer polls on that interval, not faster", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-steady-poll-")));
    try {
      const home = join(dir, "home"), evidence = join(dir, "evidence"), id = "0199a2b4-1c2d-7e3f-8a9b-0c1d2e3f4a5b";
      await mkdir(join(home, "sessions"), { recursive: true }); await mkdir(evidence);
      await writeFile(join(home, "sessions", `rollout-x-${id}.jsonl`), "");
      const observer = new CodexLiveObserver(home, ["codex"], {}, evidence, { runId: "run-1", attempt: 1, phase: "execute" });
      let polls = 0;
      const poll = observer.poll.bind(observer);
      observer.poll = async () => { polls += 1; await poll(); };
      observer.started({ type: "thread.started", thread_id: id });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await observer.finish();
      // One immediate poll, one per interval, one from finish(). mutation: the observer's setInterval back to 50 ms -> ~22, red
      expect(polls).toBeLessThanOrEqual(Math.ceil(1_000 / STEADY_POLL_MS) + 3);
      expect(polls).toBeGreaterThanOrEqual(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
