import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { codexDescriptor } from "../../../src/agents/codex.js";
import type { InstallationV1, MaterializedAgentConfigV1 } from "../../../src/agents/types.js";
import { createStopRequestSignal, runLoop } from "../../../src/controller/runLoop.js";
import { observedUsageLowerBound } from "../../../src/control/usageLowerBound.js";
import { LIVE_TOKEN_STOP_REASON } from "../../../src/budget/tokenPolicy.js";
import { CodexAdapter } from "../../../src/runtime/codex/codexAdapter.js";
import { parseCodexConfig } from "../../../src/runtime/codex/protocol.js";
import { observedTokensOf } from "../../../src/runtime/types.js";
import { codexFixture } from "./fixture.js";

// Codex phase isolation (ccloop spec 2026-10-18 §3.5, human's ruling): a codex phase refused before spawn started no process
// and sent no token, so its usage is booked 0 (`neverStarted`, a named exception to "usage is never booked as 0"); setting
// up the isolation fails the same way every time, so the refusal is final -- not retried, and not turned into a handoff
// boundary -- as a codex-skills-* setup failure is today.
async function world(catalog: unknown, mode = "integration") {
  const f = await codexFixture(mode);
  const source = join(f.dir, "source-codex-home");
  await mkdir(source); await writeFile(join(source, "auth.json"), "{}"); await writeFile(join(source, "config.toml"), "");
  const cache = await realpath(await mkdtemp(join(tmpdir(), "ccloop-phase-iso-cache-")));
  vi.stubEnv("CCLOOP_CACHE_DIR", cache);
  await writeFile(`${f.marker}.catalog.json`, JSON.stringify(catalog));
  const installation: InstallationV1 = { kind: "codex", command: f.config.command as [string, ...string[]], version: "9.9.9-fake", configDir: source,
    timeoutMs: 10_000, killGraceMs: 50, sandbox: "workspace-write", budgetMode: "soft" };
  const adapter = new CodexAdapter(parseCodexConfig(f.config), { CODEX_HOME: source }, undefined, { installation, rateLimitDelaysMs: [10, 10, 10] });
  const base = join(cache, "codex-home", createHash("sha256").update(`${await realpath(process.execPath)}\0${source}`).digest("hex"));
  return { ...f, source, cache, installation, adapter, base };
}
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a rejection"); }, (error: unknown) => error);

afterEach(() => { vi.unstubAllEnvs(); });

it("writes a live rollout watermark for a stalled call without changing stdout retry usage", async () => {
  const w = await world({ mcp: [] }, "rollout-usage");
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: 100 });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: w.installation, rateLimitDelaysMs: [] });
  const error = await failure(adapter.plan(w.context)) as Error & { observedTokens?: number | null };
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(error.message).toContain("codex-stalled:");
  expect(error.observedTokens).toBeNull();
  expect(JSON.parse(readFileSync(join(dir, "usage-lower-bound.json"), "utf8"))).toEqual({ tokens: 125 });
  expect(await observedUsageLowerBound(w.dir)).toBe(125);
  expect(JSON.parse(readFileSync(join(dir, "failure-cause.json"), "utf8"))).toMatchObject({ usageObserved: true, observedTokens: 125, observedTokensSource: "max(stdout, codex-live-rollout)" });
}, 30_000);

it("does not create a rollout floor for a live-observation abort", async () => {
  // Ruling: human approved rewriting the criteria this batch needs (Orca session c9926f89, 2026-12-03, implementer brief:
  // "rewrite any test criteria that need it"). Rewritten whole, same expectation: the abort now carries the reason runLoop's
  // live-token stop gives it (LIVE_TOKEN_STOP_REASON) -- the stop whose observed total runLoop books -- where it used to be
  // a bare abort(), which is what runLoop's per-attempt timeout sends and which now keeps a floor (#520 residual, above).
  // Named by the human under Rule 15 (Orca session 74135111, 2026-12-03: "phaseIsolationAdapter.test.ts 两条 … => 同意").
  const w = await world({ mcp: [] }, "rollout-usage");
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: null });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: w.installation });
  const controller = new AbortController();
  const error = await failure(adapter.plan({ ...w.context, abortSignal: controller.signal,
    onObservedUsage: tokens => { if (tokens >= 125) controller.abort(LIVE_TOKEN_STOP_REASON); } })) as Error;
  expect(error.message).toContain("codex-aborted:");
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8")).reason).toBe("aborted");
  expect(existsSync(join(dir, "usage-lower-bound.json"))).toBe(false);
}, 30_000);

async function stallRacedBy(reason: string | undefined) {
  const w = await world({ mcp: [] }, "rollout-usage-retry");
  // The idle limit is above node's start-up time, so the fake's SIGTERM handler (the TERM marker) is in place before the
  // watchdog fires; at 100 ms, under load 155, the poll below twice never saw TERM (the fake most likely died first).
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: 2_000, killGraceMs: 1_000 });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: w.installation, rateLimitDelaysMs: [] });
  const controller = new AbortController();
  const pending = failure(adapter.plan({ ...w.context, abortSignal: controller.signal }));
  await expect.poll(() => { try { return readFileSync(`${w.marker}.term`, "utf8"); } catch { return ""; } }, { timeout: 10_000 }).toContain("TERM");
  controller.abort(reason);
  const error = await pending as Error;
  expect(error.message).toContain("codex-stalled:");
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8")).reason).toBe("stalled");
  return JSON.parse(readFileSync(join(dir, "usage-lower-bound.json"), "utf8")) as unknown;
}

it("keeps the prior stdout floor when a live-token stop races a watchdog stall", async () => {
  // Ruling: as "does not create a rollout floor for a live-observation abort" above (Orca session c9926f89). Rewritten whole,
  // same expectation (the stdout floor, 15): the racing abort is now the live-token stop, whose observed total runLoop books;
  // a bare abort racing a stall now keeps the rollout floor (the next test).
  // Named by the human under Rule 15 (Orca session 74135111, 2026-12-03: "phaseIsolationAdapter.test.ts 两条 … => 同意").
  expect(await stallRacedBy(LIVE_TOKEN_STOP_REASON)).toEqual({ tokens: 15 });
}, 30_000);

it("#520: keeps the rollout floor when an abort that is not a live-token stop races a watchdog stall", async () => {
  // rollout 125 less the 15 stdout reported (booked): nobody else saw the other 110.
  expect(await stallRacedBy(undefined)).toEqual({ tokens: 110 });
}, 30_000);

// Orca #520 residual (Orca session c9926f89, 2026-12-03): the rollout floor was written only for a watchdog stall. A call
// stopped by its own timeout, or by an abort that is not a live-token stop (runLoop's per-attempt timeout aborts with no
// reason), ended with no turn.completed, so stdout showed nothing, no floor was written and the live usage was lost: only a
// live-token stop's observed total is booked by runLoop (budgetStopTokens), so only that stop may leave no rollout floor.
it("#520: writes the live rollout floor for a call its own timeout stopped before any turn.completed", async () => {
  const w = await world({ mcp: [] }, "rollout-usage");
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: null, timeoutMs: 1_500 });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: { ...w.installation, timeoutMs: 1_500 }, rateLimitDelaysMs: [] });
  const error = await failure(adapter.plan(w.context)) as Error & { observedTokens?: number | null };
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8")).reason, "precondition: the call's own timeout stopped it").toBe("timeout");
  expect(error.observedTokens).toBeNull();
  expect(JSON.parse(readFileSync(join(dir, "usage-lower-bound.json"), "utf8"))).toEqual({ tokens: 125 });
  expect(await observedUsageLowerBound(w.dir)).toBe(125);
}, 30_000);

it("#520: writes the live rollout floor for a call an abort that is not a live-token stop ended", async () => {
  const w = await world({ mcp: [] }, "rollout-usage");
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: null });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: w.installation });
  const controller = new AbortController();
  // As runPhaseWithTimeout's timeout does: abort() with no reason, after the call's live usage was seen.
  const error = await failure(adapter.plan({ ...w.context, abortSignal: controller.signal,
    onObservedUsage: tokens => { if (tokens >= 125) setTimeout(() => controller.abort(), 50); } })) as Error;
  expect(error.message).toContain("codex-aborted:");
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(JSON.parse(readFileSync(join(dir, "usage-lower-bound.json"), "utf8"))).toEqual({ tokens: 125 });
}, 30_000);

it("#520 end to end: runLoop's per-attempt timeout leaves the codex call's live usage as the run's floor", async () => {
  const w = await world({ mcp: [] }, "rollout-usage");
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: null });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: w.installation, rateLimitDelaysMs: [] });
  const contract = { ...w.contract, executionPolicy: { ...w.contract.executionPolicy, perAttemptTimeoutMs: 2_000, maxAttempts: 1 } };
  await runLoop(contract, w.runDir, adapter);
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8")).reason, "precondition: runLoop's timeout aborted the call").toBe("aborted");
  expect(await observedUsageLowerBound(w.dir)).toBe(125);
}, 30_000);

it("keeps only the unbooked difference when a live-watermark stall succeeds on retry", async () => {
  const w = await world({ mcp: [] }, "rollout-usage-retry");
  const config = parseCodexConfig({ ...w.config, idleTimeoutMs: 100 });
  const adapter = new CodexAdapter(config, { CODEX_HOME: w.source }, undefined, { installation: w.installation, rateLimitDelaysMs: [1] });
  await expect(adapter.plan(w.context)).resolves.toMatchObject({ summary: "fixture", tokenUsage: 30 });
  const calls = (await readdir(join(w.runDir, "codex", "1", "plan"))).filter(name => name.startsWith("call-"));
  expect(calls).toHaveLength(2);
  const callDir = (name: string) => join(w.runDir, "codex", "1", "plan", name);
  const firstName = calls.find(name => JSON.parse(readFileSync(join(callDir(name), "outcome.json"), "utf8")).reason === "stalled")!;
  const secondName = calls.find(name => JSON.parse(readFileSync(join(callDir(name), "outcome.json"), "utf8")).reason === "completed")!;
  const first = callDir(firstName);
  const second = callDir(secondName);
  expect(JSON.parse(readFileSync(join(first, "usage-lower-bound.json"), "utf8"))).toEqual({ tokens: 110 });
  expect(JSON.parse(readFileSync(join(second, "retry-usage.json"), "utf8"))).toMatchObject({ priorObservedTokens: 15 });
  expect(await observedUsageLowerBound(w.dir)).toBe(110);
}, 30_000);

it("keeps completed stdout usage authoritative instead of writing a live floor", async () => {
  const w = await world({ mcp: [] }, "rollout-usage-complete");
  const adapter = new CodexAdapter(parseCodexConfig(w.config), { CODEX_HOME: w.source }, undefined, { installation: w.installation });
  await expect(adapter.plan(w.context)).resolves.toMatchObject({ summary: "done", tokenUsage: 125 });
  const calls = await readdir(join(w.runDir, "codex", "1", "plan"));
  const dir = join(w.runDir, "codex", "1", "plan", calls.find(name => name.startsWith("call-"))!);
  expect(existsSync(join(dir, "usage-lower-bound.json"))).toBe(false);
}, 30_000);

it("a refused phase throws neverStarted and books 0", async () => {
  const w = await world({ mcpExitCode: 1 });
  const error = await failure(w.adapter.plan(w.context));
  expect((error as Error).message.startsWith("codex-phase-isolation-no-mcp-list: ")).toBe(true);
  expect(observedTokensOf(error)).toBe(0);
  expect((await readdir(join(w.runDir, "codex", "1", "plan"))).filter((name) => name.startsWith("call-"))).toHaveLength(1);
}, 30_000);

it("a run whose plan phase is refused fails with the refusal, books 0 and is not retried", async () => {
  const w = await world({ mcpExitCode: 1 });
  w.contract.executionPolicy.maxAttempts = 2;
  const phases: { phase: string; tokenUsage?: number | null }[] = [];
  const state = await runLoop(w.contract, w.runDir, w.adapter, { onPhaseSettled: async (observation) => { phases.push(observation as never); } });
  expect(state.status).toBe("failed");
  expect(state.stopReason).toMatch(/codex-phase-isolation-no-mcp-list: /);
  expect(phases).toEqual([expect.objectContaining({ phase: "plan", tokenUsage: 0 })]);
  expect(existsSync(`${w.marker}.argv`)).toBe(false);
}, 30_000);

it("a refusal under a handoff request still fails the run, not a handoff boundary", async () => {
  const w = await world({ sleepMs: 300, mcpExitCode: 1 });
  const stopRequested = createStopRequestSignal();
  const watcher = setInterval(() => { if (existsSync(`${w.marker}.catalog-calls`)) stopRequested.requested = true; }, 5);
  try {
    const state = await runLoop(w.contract, w.runDir, w.adapter, { stopRequested });
    expect(state.status).toBe("failed");
    expect(state.stopReason).toContain("codex-phase-isolation-no-mcp-list");
  } finally { clearInterval(watcher); }
}, 30_000);

it("the descriptor's adapter isolates codex phases", async () => {
  const w = await world({ mcp: [] });
  const materialized: MaterializedAgentConfigV1 = { schema: "ccloop-agent-config-v1", kind: "codex", installation: w.installation,
    selection: { agent: "codex", model: "gpt-6-sol", contextWindow: "agent-default" } };
  await codexDescriptor.createAdapter(materialized).plan(w.context);
  const env = JSON.parse(readFileSync(`${w.marker}.phase-env.json`, "utf8")) as { CODEX_HOME: string };
  expect(env.CODEX_HOME).toBe(join(w.base, "codex-home"));
  expect(env.CODEX_HOME).not.toBe(w.source);
}, 30_000);

// Orca tester issue 125 (session 3cfc2e73): the MCP probe's reason (here a config file codex cannot load) used to reach
// only a stderr log line; the refusal said "no MCP server list" and nothing else. It now rides in the refusal's message,
// in failureCause.detail (bounded to 512 bytes like every other detail) and in outcome.json. The cause stays unknown.
it("a refusal for a missing MCP list names the probe's reason, bounded", async () => {
  const w = await world({ mcpExitCode: 1, stderr: `${"x".repeat(2000)} Error loading config.toml: model_catalog_json: No such file or directory` });
  const state = await runLoop(w.contract, w.runDir, w.adapter);
  expect(state.status).toBe("failed");
  expect(state.stopReason).toMatch(/codex-phase-isolation-no-mcp-list: \S+: agent-catalog-unavailable: exit 1 · stage exit · elapsedMs \d+ · stderr: x+ Error loading config\.toml: model_catalog_json/);
  const detail = state.failureCause?.detail ?? "";
  expect(state.failureCause).toMatchObject({ cause: "unknown", phase: "plan" });
  expect(detail).toMatch(/^codex-phase-isolation-no-mcp-list: agent-catalog-unavailable: exit 1 · stage exit · elapsedMs \d+ · stderr: x+/);
  expect(Buffer.byteLength(detail, "utf8")).toBeLessThanOrEqual(512);
  const callDir = join(w.runDir, "codex", "1", "plan", (await readdir(join(w.runDir, "codex", "1", "plan"))).find((name) => name.startsWith("call-"))!);
  const recorded = JSON.parse(readFileSync(join(callDir, "outcome.json"), "utf8")) as { reason: string; refusalDetail?: string };
  expect(recorded.reason).toBe("codex-phase-isolation-no-mcp-list");
  expect(recorded.refusalDetail).toMatch(/model_catalog_json: No such file or directory$/);
}, 30_000);
