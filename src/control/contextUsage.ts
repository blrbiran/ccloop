import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTEXT_MEASURE, CONTEXT_USAGE_DIR, CONTEXT_USAGE_NAME, CONTEXT_USAGE_SCHEMA } from "../runtime/contextUsage.js";

export type ContextUsageV1 = {
  current: { callId: string; attempt: number; phase: "plan" | "execute" | "verify"; contextTokens: number; peak: number; revision: number; observedAt: string };
  runPeak: number;
  measure: typeof CONTEXT_MEASURE;
};

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * Orca #644 round eight (Orca spec 2026-12-09 §4 finding 8): the run's loop-phase calls' context usage files
 * (`<sourceDir>/run/context-usage/`, src/runtime/contextUsage.ts), folded. `current` is the call whose reading is newest
 * (observedAt, then revision, then name); `runPeak` is the largest `peak` over every call. A file that is not a regular,
 * well-formed v1 document named for its call is skipped: advisory data never fails collect. Null when no call left one.
 */
export async function contextUsageOf(sourceDir: string): Promise<ContextUsageV1 | null> {
  const dir = join(sourceDir, "run", CONTEXT_USAGE_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  let current: ContextUsageV1["current"] | null = null, runPeak = 0;
  for (const name of names.sort()) {
    const match = CONTEXT_USAGE_NAME.exec(name);
    if (match === null) continue;
    // lstat: a symlink is never followed, so every file read stays inside the run directory.
    if (!(await lstat(join(dir, name)).catch(() => null))?.isFile()) continue;
    const value = await readFile(join(dir, name), "utf8").then((text) => JSON.parse(text) as unknown).catch(() => null);
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const usage = value as Record<string, unknown>;
    const callId = match[4]!;
    if (usage.schema !== CONTEXT_USAGE_SCHEMA || usage.measure !== CONTEXT_MEASURE || usage.callId !== callId || !positive(usage.contextTokens)
      || !positive(usage.peak) || usage.peak < usage.contextTokens || !positive(usage.revision)
      || typeof usage.observedAt !== "string" || Number.isNaN(Date.parse(usage.observedAt))) continue;
    const reading = { callId, attempt: Number(match[2]), phase: match[3] as ContextUsageV1["current"]["phase"], contextTokens: usage.contextTokens,
      peak: usage.peak, revision: usage.revision, observedAt: new Date(Date.parse(usage.observedAt)).toISOString() };
    runPeak = Math.max(runPeak, reading.peak);
    if (current === null || newer(reading, current)) current = reading;
  }
  return current === null ? null : { current, runPeak, measure: CONTEXT_MEASURE };
}

function newer(left: ContextUsageV1["current"], right: ContextUsageV1["current"]): boolean {
  const order = Date.parse(left.observedAt) - Date.parse(right.observedAt) || left.revision - right.revision;
  return order !== 0 ? order > 0 : left.callId > right.callId;
}
