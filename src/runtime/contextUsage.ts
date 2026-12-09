import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Orca #644 round eight (Orca spec 2026-12-09-context-observation-and-handoff-delivery-design.md §2.2, §4 finding 8): a loop
 * phase call's context occupancy, as the agent itself reported it. One file per call, with this call's process as its only
 * writer: `<runDir>/context-usage/<kind>.<attempt>.<phase>.<callId>.json` (contextUsagePath), beside the call's evidence
 * directory rather than in it, so the call directory's file set is unchanged. `contextTokens` is the provider-reported input of the main agent's most recent
 * completed request (claude: input + cache_read + cache_creation of the main stream's message_start; codex:
 * last_token_usage.input_tokens, which already holds the cached input; omp: input + cacheRead + cacheWrite of the latest
 * assistant message_end). `peak` is this call's maximum; `revision` grows by one per change and never on a repeat.
 * The claude runner writes the same document from scripts/claude-stream.mjs (createContextUsageWriter).
 */
export const CONTEXT_USAGE_DIR = "context-usage";
export const CONTEXT_USAGE_NAME = /^(claude|codex|omp)\.([1-9][0-9]{0,8})\.(plan|execute|verify)\.(call-[A-Za-z0-9]{1,64})\.json$/;

/** `<runDir>/<kind>/<attempt>/<phase>/<callId>` → `<runDir>/context-usage/<kind>.<attempt>.<phase>.<callId>.json`. */
export function contextUsagePath(evidenceDir: string): string {
  const phaseDir = dirname(evidenceDir), attemptDir = dirname(phaseDir), kindDir = dirname(attemptDir);
  return join(dirname(kindDir), CONTEXT_USAGE_DIR, [basename(kindDir), basename(attemptDir), basename(phaseDir), basename(evidenceDir)].join(".") + ".json");
}
export const CONTEXT_USAGE_SCHEMA = "ccloop-context-usage-v1";
export const CONTEXT_MEASURE = "ccloop-context-usage-v1";

export type ContextUsageFileV1 = { schema: typeof CONTEXT_USAGE_SCHEMA; callId: string; contextTokens: number; peak: number;
  revision: number; measure: typeof CONTEXT_MEASURE; observedAt: string };

/**
 * Creates `<runDir>/context-usage` (not its parents) at a call's start, so no later write creates a directory: a writer
 * that outlives its run directory's removal then fails its write instead of bringing the directory back. Best effort.
 */
export function prepareContextUsageDir(evidenceDir: string): void {
  try { mkdirSync(dirname(contextUsagePath(evidenceDir)), { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") process.stderr.write(`ccloop: context usage directory not created: ${String(error)}\n`); }
}

export class ContextUsageWriter {
  private last = 0;
  private peak = 0;
  private revision = 0;
  constructor(private readonly evidenceDir: string) { prepareContextUsageDir(evidenceDir); }
  /** One main-agent request's context tokens. A value that is not a positive safe integer, or repeats the last, changes nothing. */
  observe(contextTokens: unknown): void {
    if (typeof contextTokens !== "number" || !Number.isSafeInteger(contextTokens) || contextTokens <= 0 || contextTokens === this.last) return;
    this.last = contextTokens;
    this.peak = Math.max(this.peak, contextTokens);
    const usage: ContextUsageFileV1 = { schema: CONTEXT_USAGE_SCHEMA, callId: basename(this.evidenceDir), contextTokens, peak: this.peak,
      revision: ++this.revision, measure: CONTEXT_MEASURE, observedAt: new Date().toISOString() };
    // Atomic publication: collect reads the previous document or this one, never half.
    const path = contextUsagePath(this.evidenceDir), tmp = `${path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(usage), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      // Advisory data: a failed write never fails the call; it is said once per failure on stderr.
      process.stderr.write(`ccloop: context usage not written: ${String(error)}\n`);
    }
  }
}
