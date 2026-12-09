import { isAbsolute } from "node:path";
import { z } from "zod";
import type { AgentDescriptor } from "./registry.js";
import { OmpAdapter } from "../runtime/omp/ompAdapter.js";
import { ompSingleCallExecution } from "./ompModels.js";
import { AgentError, assertContextOption, assertModel, commonSearchDirs } from "./types.js";

export const ompDescriptor: AgentDescriptor = {
  kind: "omp",
  binary: "omp",
  searchDirs: ({ home, platform }) => commonSearchDirs({ home, platform }),
  configDirEnv: "PI_CODING_AGENT_DIR",
  defaultsForInstallation: (installation) => ({ model: installation.defaultModel as string, contextWindow: "agent-default" }),
  contextOptions: ["agent-default"],
  installationExtras: {
    command: z.tuple([z.string().min(1).refine(isAbsolute)]),
    defaultModel: z.string().min(1).max(200).regex(/^[^/\s]+\/.+$/u),
    profile: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).nullable(),
    // Declared context window (#70 spec §2.1): fills a selected row whose window is null.
    declaredContextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  },
  draftInstallationExtras: { profile: null },
  validateInstallation(installation) {
    if (installation.profile !== null && installation.configDir !== null) {
      throw new AgentError("agents-table-invalid", "omp named profile cannot use configDir");
    }
  },
  validateSelection(selection) {
    assertModel(selection.model);
    assertContextOption(["agent-default"], selection);
    if (!/^[^/\s]+\/.+$/u.test(selection.model)) throw new AgentError("agent-selection-invalid", "omp model must be provider-qualified");
  },
  capabilities(_config, row, declaredWindow) {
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
      // OMP single call (Orca spec 2026-10-14 §1.2, §3.2): the selected catalog row's window, omp's defaults included.
      // Declared window (#70 spec §2.2): only when materialize passes one (the row's window is null).
      contextWindowTokens: row?.contextWindow ?? declaredWindow ?? null,
      requestBoundProof: null,
    };
  },
  singleCallExecution(_config, row) { return ompSingleCallExecution(row); },
  singleCallOutputCap(_config, row) { return row?.maxTokens ?? null; },
  createAdapter(config, options) { return new OmpAdapter(config, options?.ompSkillsDir); },
};
