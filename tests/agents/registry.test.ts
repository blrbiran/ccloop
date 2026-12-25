import { describe, expect, it } from "vitest";
import { claudeDescriptor, claudeModelArgument } from "../../src/agents/claude.js";
import { codexDescriptor, toCodexConfig } from "../../src/agents/codex.js";
import { ompDescriptor } from "../../src/agents/omp.js";
import { getDescriptor, listDescriptors } from "../../src/agents/registry.js";
import { AGENT_ERROR_CODES, AgentError, type AgentSelectionV1, type MaterializedAgentConfigV1 } from "../../src/agents/types.js";
import { ClaudeAgentAdapter } from "../../src/runtime/claude/claudeAgentAdapter.js";
import { CodexAdapter } from "../../src/runtime/codex/codexAdapter.js";

function config(kind: "claude" | "codex", selection: Partial<AgentSelectionV1> = {}): MaterializedAgentConfigV1 {
  const extras = kind === "codex" ? { sandbox: "workspace-write", budgetMode: "soft" } : {};
  return {
    schema: "ccloop-agent-config-v1",
    kind,
    installation: { kind, command: ["/bin/echo"], version: "1.2.3", configDir: null, timeoutMs: 1000, killGraceMs: 50, ...extras },
    selection: { agent: kind, model: kind === "claude" ? "claude-opus-5-5" : "gpt-6-sol", contextWindow: "agent-default", ...selection },
  };
}

describe("agent descriptors", () => {
  // Human ruling (2026-10-13, session 808feb6a): OMP is a registered kind; this criterion is rewritten whole, not loosened.
  it("registers exactly claude, codex and omp, and names an unknown kind as a missing installation", () => {
    expect(listDescriptors().map((descriptor) => descriptor.kind)).toEqual(["claude", "codex", "omp"]);
    expect(getDescriptor("codex")).toBe(codexDescriptor);
    expect(getDescriptor("omp")).toBe(ompDescriptor);
    expect(() => getDescriptor("opencode")).toThrow(expect.objectContaining({ code: "agent-installation-missing" }));
  });

  // Controller ruling (2026-09-26): a CLI prints an AgentError's message verbatim, so it must start with the code.
  it("puts the code first in an AgentError's message, with the detail after it", () => {
    expect(new AgentError("agent-version-drift", "claude: table 2.1.282, observed 2.1.283").message).toBe("agent-version-drift: claude: table 2.1.282, observed 2.1.283");
    expect(new AgentError("agent-unselected").message).toBe("agent-unselected");
    expect(AGENT_ERROR_CODES).toContain("agent-selection-file-invalid");
  });

  it("carries the defaults Task 0 measured (progress §1): claude-opus-5-5 with 1M expressible, gpt-6-sol default-only", () => {
    expect(claudeDescriptor.defaults).toEqual({ model: "claude-opus-5-5", contextWindow: "agent-default" });
    expect(claudeDescriptor.contextOptions).toEqual(["agent-default", 1_000_000]);
    expect(claudeDescriptor.configDirEnv).toBe("CLAUDE_CONFIG_DIR");
    expect(codexDescriptor.defaults).toEqual({ model: "gpt-6-sol", contextWindow: "agent-default" });
    expect(codexDescriptor.contextOptions).toEqual(["agent-default"]);
    expect(codexDescriptor.configDirEnv).toBe("CODEX_HOME");
  });

  // A model becomes a CLI argument (spec §12 I14): it must never be readable as a flag or split into two arguments.
  it.each([
    ["", "empty"],
    ["-p", "flag-like"],
    ["--dangerously-skip-permissions", "flag-like"],
    ["claude opus", "space"],
    ["claude\topus", "tab"],
    ["claude\nopus", "newline"],
    ["claude\u0000opus", "control character"],
    ["x".repeat(201), "longer than 200"],
  ])("rejects the model %j (%s) for both kinds as agent-selection-invalid", (model) => {
    for (const descriptor of [claudeDescriptor, codexDescriptor]) {
      expect(() => descriptor.validateSelection({ agent: descriptor.kind, model, contextWindow: "agent-default" }))
        .toThrow(expect.objectContaining({ code: "agent-selection-invalid" }));
    }
  });

  // Orca backlog #13(a), rewritten under the human's 2026-09-29 authorization (Orca session 2f65a729, "#13(a)/(b) 改测试部分
  // 同意"): "sonnet[1m]" is no longer an opaque alias -- a model carrying the [1m] suffix is refused as
  // agent-context-unsupported (tests/agents/claudeModelSuffix.test.ts); every other opaque model is still accepted.
  it("accepts opaque models it cannot interpret, including 200 characters", () => {
    for (const model of ["opus", "litellm/anthropic/claude-x", "x".repeat(200)]) {
      expect(() => claudeDescriptor.validateSelection({ agent: "claude", model, contextWindow: "agent-default" })).not.toThrow();
    }
  });

  it("accepts a context window only when the kind can express it", () => {
    expect(() => claudeDescriptor.validateSelection({ agent: "claude", model: "opus", contextWindow: 1_000_000 })).not.toThrow();
    expect(() => claudeDescriptor.validateSelection({ agent: "claude", model: "opus", contextWindow: 200_000 }))
      .toThrow(expect.objectContaining({ code: "agent-context-unsupported" }));
    expect(() => codexDescriptor.validateSelection({ agent: "codex", model: "gpt-6-sol", contextWindow: 1_000_000 }))
      .toThrow(expect.objectContaining({ code: "agent-context-unsupported" }));
  });

  // Spec §12 I6: a requested window is not an observation; only claude's verified 1M mapping is reported.
  // Human ruling (2026-10-15, Orca session 026d10e3): title renamed only -- omp reports its catalog row's contextWindow (src/agents/omp.ts capabilities), which this criterion does not assert; its assertions are unchanged.
  // Rewritten for the every-agent requirement chain (Orca spec 2026-10-15 §2.3, §7, ruling R5; human named E4 on 2026-10-15):
  // claude's agent-default window is the 200000 lower bound. Ruling: human named E4 in Orca session a852f96a, 2026-10-15.
  it("reports claude's contextWindowTokens as 200000 for agent-default and 1M for its verified mapping, and codex's as null without a catalog row (omp reads its own from its catalog row)", () => {
    expect(claudeDescriptor.capabilities(config("claude", { contextWindow: 1_000_000 })).contextWindowTokens).toBe(1_000_000);
    expect(claudeDescriptor.capabilities(config("claude")).contextWindowTokens).toBe(200_000);
    // Ruling #225/#297: isolated loop phases observe responses while running; context input remains unavailable.
    // Rewritten for Orca #644 round eight: the person granted "批准改写所有必要的判据" (2026-12-09) and ruled the same day to
    // activate the context-observation protocol; loop phases now report context occupancy, so the loop view says realtime.
    // Ruling: this rewrite was ratified by name by the owner on 2026-12-25 (question dialog, relayed by Orca session c0a392e9):
    // the 2026-12-09 grant above was general, and Rule 15 asks for the criterion to be named. Its assertions are unchanged.
    expect(codexDescriptor.capabilities(config("codex"))).toEqual({
      usageObservation: "realtime",
      budgetEnforcement: "soft",
      contextObservation: "realtime",
      handoffControl: "durable",
      handoffExecution: "mechanical-in-run-v1",
      contextWindowTokens: null,
      requestBoundProof: null,
    });
  });

  it("spells 1M for the claude CLI as the [1m] model suffix and nothing else", () => {
    expect(claudeModelArgument({ agent: "claude", model: "claude-opus-5-5", contextWindow: 1_000_000 })).toBe("claude-opus-5-5[1m]");
    expect(claudeModelArgument({ agent: "claude", model: "claude-opus-5-5", contextWindow: "agent-default" })).toBe("claude-opus-5-5");
  });

  it("builds the codex runtime config from the installation and the selected model", () => {
    const materialized = config("codex", { model: "gpt-6-luna" });
    expect(toCodexConfig(materialized)).toEqual({
      command: ["/bin/echo"], model: "gpt-6-luna", budgetMode: "soft", sandbox: "workspace-write", timeoutMs: 1000, killGraceMs: 50,
    });
    expect(codexDescriptor.createAdapter(materialized)).toBeInstanceOf(CodexAdapter);
  });

  // Rewritten for agent selection (2026-09-26, human ruling: "同意修改几个仓库的现有test"): T1 left claude's
  // createAdapter throwing a T3-placeholder error code (now removed from AGENT_ERROR_CODES); T3 lands
  // ClaudeAgentAdapter, so this now encodes that claude's descriptor builds a real adapter instance.
  it("builds a ClaudeAgentAdapter from the claude descriptor", () => {
    expect(claudeDescriptor.createAdapter(config("claude"))).toBeInstanceOf(ClaudeAgentAdapter);
  });
});
