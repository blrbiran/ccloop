// Orca #644: the CPU a run's two other steady pollers cost while nothing changes -- the live-ceiling watch
// (src/control/liveCeilingFile.ts) and codex's live-usage observer (src/runtime/codex/liveUsage.ts) -- measured in this
// process with process.cpuUsage() over a window, against an idle baseline of the same length.
// Run from any ccloop tree: CCLOOP_ROOT=<tree> node --import tsx docs/research/2026-12-08-poller-cpu.mts  (WINDOW_MS)
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.env.CCLOOP_ROOT ?? process.cwd();
const windowMs = Number(process.env.WINDOW_MS ?? 20_000);
const { createLiveCeilingWatch, writeLiveCeiling } = await import(join(root, "src/control/liveCeilingFile.ts"));
const { ensurePrivateDirectory } = await import(join(root, "src/control/paths.ts"));
const { CodexLiveObserver } = await import(join(root, "src/runtime/codex/liveUsage.ts"));

const cpuOver = async (ms: number): Promise<number> => {
  const start = process.cpuUsage();
  await new Promise((r) => setTimeout(r, ms));
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
};
const keepAlive = setInterval(() => undefined, 60_000);
const idle = await cpuOver(windowMs);

const dir = await realpath(await mkdtemp(join(tmpdir(), "ccloop-poller-cpu-")));
try {
  const sourceDir = join(dir, "source");
  await mkdir(sourceDir);
  await ensurePrivateDirectory(sourceDir, join(sourceDir, "control"));
  const seed = { protocol: 1, revision: 1, tokens: 1_000_000, cause: "group" };
  let ceilingMs: number | string;
  try {
    await writeLiveCeiling(sourceDir, seed);
    const watch = createLiveCeilingWatch(sourceDir, seed);
    ceilingMs = await cpuOver(windowMs);
    await watch.stop();
  } catch (error) { ceilingMs = `skipped: ${String(error)}`; }

  const home = join(dir, "codex-home"), evidence = join(dir, "evidence"), id = "0199a2b4-1c2d-7e3f-8a9b-0c1d2e3f4a5b";
  await mkdir(join(home, "sessions", "2026", "12", "08"), { recursive: true }); await mkdir(evidence);
  await writeFile(join(home, "sessions", "2026", "12", "08", `rollout-2026-12-08T00-00-00-${id}.jsonl`), `${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 10 } } } })}\n`);
  const observer = new CodexLiveObserver(home, ["codex"], {}, evidence, { runId: "run-1", attempt: 1, phase: "execute" });
  observer.started({ type: "thread.started", thread_id: id });
  const usageMs = await cpuOver(windowMs);
  await observer.finish();
  console.log(JSON.stringify({ root, windowMs, idleCpuMs: Math.round(idle), liveCeilingCpuMs: typeof ceilingMs === "number" ? Math.round(ceilingMs) : ceilingMs, liveUsageCpuMs: Math.round(usageMs) }));
} finally {
  clearInterval(keepAlive);
  await rm(dir, { recursive: true, force: true });
}
