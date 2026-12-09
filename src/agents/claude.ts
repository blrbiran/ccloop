import { join } from "node:path";
import { ClaudeAgentAdapter } from "../runtime/claude/claudeAgentAdapter.js";
import type { AgentDescriptor } from "./registry.js";
import {
  AgentError,
  assertContextOption,
  assertModel,
  commonSearchDirs,
  type AgentSelectionV1,
  type ContextWindow,
} from "./types.js";

const ONE_MILLION = 1_000_000;
const CONTEXT_OPTIONS: ContextWindow[] = ["agent-default", ONE_MILLION];

/**
 * The one place the 1M window is spelled for the claude CLI: `--model <model>[1m]` (Task 0, progress §1:
 * the claude 2.1.282 binary carries "append [1m] to the model name for 1M").
 */
export function claudeModelArgument(selection: AgentSelectionV1): string {
  return selection.contextWindow === ONE_MILLION ? `${selection.model}[1m]` : selection.model;
}

export const claudeDescriptor: AgentDescriptor = {
  kind: "claude",
  binary: "claude",
  searchDirs: ({ home, platform }) => [join(home, ".claude", "local"), ...commonSearchDirs({ home, platform })],
  configDirEnv: "CLAUDE_CONFIG_DIR",
  defaults: { model: "claude-opus-5-5", contextWindow: "agent-default" },
  contextOptions: CONTEXT_OPTIONS,
  installationExtras: {},
  draftInstallationExtras: {},
  // Orca paid claude round (2026-09-27, human ruling on its findings): a bare `claude -p` loads the person's user
  // settings, hooks, plugins and MCP servers, and may not edit files. The draft isolates the call the way the paid round
  // did; the table is the person's to change, and `command` is outside configHash, so changing it strands no group.
  draftCommandArgs: [
    "--permission-mode", "acceptEdits",
    "--no-session-persistence",
    "--setting-sources", "project,local",
    "--strict-mcp-config",
    "--disable-slash-commands",
    // Human ruling 2026-09-27 ("B4 … 根治"): even with --no-session-persistence, claude made an empty
    // ~/.claude/projects/<cwd>/memory/ at start-up for every target repository; turning auto memory off stops it
    // (measured with the API unreachable: the directory appears without this setting and not with it).
    "--settings", '{"autoMemoryEnabled":false}',
    // Human ruling 2026-09-27 ("放，默认填100USD"): claude's own spending cap for each call.
    "--max-budget-usd", "100",
  ],
  validateSelection(selection) {
    assertModel(selection.model);
    assertContextOption(CONTEXT_OPTIONS, selection);
    // Orca backlog #13(a) (2026-09-29; Orca agent selection spec §12 m-5): the CLI reads a `[1m]` model suffix as the
    // 1M window (claudeModelArgument above), so a model that already carries one would get 1M under "agent-default"
    // -- with capabilities answering contextWindowTokens null -- or be sent as `[1m][1m]`. Refused, never rewritten:
    // the window is chosen by contextWindow alone.
    // *** ERRATUM (Orca spec 2026-10-15 §2.3, §7, ruling R5) -- the "contextWindowTokens null" above is superseded:
    // "agent-default" is now reported as 200000 (see the capabilities note below); the refusal itself is unchanged. ***
    if (/\[1m\]$/i.test(selection.model)) {
      throw new AgentError("agent-context-unsupported", `model ${JSON.stringify(selection.model)} carries the [1m] suffix; choose contextWindow ${ONE_MILLION} instead`);
    }
  },
  capabilities(config) {
    return {
      usageObservation: "phase-end",
      budgetEnforcement: "soft",
      // Orca #644 round eight (person's grant 2026-12-09, "批准改写所有必要的判据"; ruling: activate the context protocol):
      // this view describes the loop phase (as codex's usageObservation does, ruling #225/#297), whose calls write
      // run/context-usage and whose collect reports it on request. A single call writes none and claims nothing: its
      // capability is singleCallExecution beside this view.
      contextObservation: "realtime",
      handoffControl: "durable",
      handoffExecution: "mechanical-in-run-v1",
      // Spec §12 I6: only a mapping Task 0 verified is reported; "agent-default" stays unknown (null).
      // *** ERRATUM (Orca spec 2026-10-15 §2.3, §7, ruling R5) -- "agent-default" is now reported as 200000: every model in
      // claude-code 2.1.300's built-in model table has a window of at least 200000 (read from the binary, no model called);
      // a native-1M model is under-reported, which only makes input-too-large trip earlier. ***
      contextWindowTokens: config.selection.contextWindow === ONE_MILLION ? ONE_MILLION : 200_000,
      requestBoundProof: null,
    };
  },
  // Orca single-call estimate (2026-09-27), Task 0 item 1 (claude 2.1.283, static only): `--tools ""` turns every tool
  // off (claude --help: 'Use "" to disable all tools') and CLAUDE_CODE_MAX_OUTPUT_TOKENS sets max_tokens.
  singleCallExecution() {
    return "v1";
  },
  // OMP single call (Orca spec 2026-10-14 §3.2): CLAUDE_CODE_MAX_OUTPUT_TOKENS takes the request's own cap.
  singleCallOutputCap() {
    return null;
  },
  createAdapter(config, options) {
    return new ClaudeAgentAdapter(config, options);
  },
};
