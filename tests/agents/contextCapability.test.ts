import { describe, expect, it } from "vitest";
import { claudeDescriptor } from "../../src/agents/claude.js";
import { codexDescriptor } from "../../src/agents/codex.js";
import { ompDescriptor } from "../../src/agents/omp.js";
import type { MaterializedAgentConfigV1 } from "../../src/agents/types.js";

// Orca #644 round eight, K-C6 (Orca spec 2026-12-09 §2.4; person's grant 2026-12-09 "批准改写所有必要的判据" and ruling to
// activate the context protocol): Orca intersects its worker profile with this view and reads contextUsage only when both say
// realtime, so an agent whose loop phases write run/context-usage but report "unavailable" would never be handed off.
const config = (kind: "claude" | "codex" | "omp", model: string) => ({
  schema: "ccloop-agent-config-v1", kind,
  installation: { kind, command: ["/bin/echo"], version: "1", configDir: null, timeoutMs: 1000, killGraceMs: 50, ...(kind === "codex" ? { sandbox: "workspace-write", budgetMode: "soft" } : {}) },
  selection: { agent: kind, model, contextWindow: "agent-default" },
}) as unknown as MaterializedAgentConfigV1;

describe("loop-phase context observation capability (Orca #644 round eight)", () => {
  it("K-C6: claude, codex and omp each report contextObservation realtime", () => {
    expect(claudeDescriptor.capabilities(config("claude", "claude-opus-5-5")).contextObservation).toBe("realtime");
    expect(codexDescriptor.capabilities(config("codex", "gpt-6-sol")).contextObservation).toBe("realtime");
    expect(ompDescriptor.capabilities(config("omp", "anthropic/claude-opus-5-5")).contextObservation).toBe("realtime");
  });
});
