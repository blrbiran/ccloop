// The executor prompt for RAW_CONTRACT with no toolRules, as the code under test must build it: the 2a2ae53 capture
// (golden-2a2ae53/executor-prompt.txt, left byte-for-byte as captured) with exactly the lines a later human-ruled change
// replaced, each written out here in full. A replaced line that is not in the capture exactly once throws, so a
// substitution cannot silently do nothing.
import { readFile } from "node:fs/promises";

// Orca session 3cfc2e73, batch D6 (Orca tester issues 123 and 138; human: 「这个session允许改写必要的判据」).
export const EXECUTOR_PROMPT_REPLACEMENTS: ReadonlyArray<readonly [before: string, ...after: string[]]> = [
  [
    'When possible, include optional taskResult metadata in that same complete or partial object: {"schema":"task-result-v1","goal":string,"completedWork":string[],"conclusions":string[],"outputs":[{"path":string,"label":string}],"limitations":string[]}.',
    'When possible, include optional taskResult metadata as one nested object under the "taskResult" key of that object, never as top-level fields: "taskResult":{"schema":"task-result-v1","goal":string,"completedWork":string[],"conclusions":string[],"outputs":[{"path":string,"label":string}],"limitations":string[]}. decisions, debug and flow, when you report them, are top-level keys beside commandOutputs, not inside taskResult.',
  ],
  // The person, 2026-12-24 (Orca session 0bf4bcd6): Orca writes the undo of landed work, so the agent is not asked for one.
  // This also retires batch D6's sentence on the undo of a change-nothing decision (issue 138).
  [
    'Also report the decisions you made in this attempt as decisions, in that same object: [{"question":string,"chose":string,"alternatives":[{"option":string,"why_not":string}],"because":string,"undo":{"how":string,"cost":string,"blast_radius":string},"scope":string,"kind":string,"importance":string}]. A decision is (a) a question you would have stopped to ask the human in an interactive session, with options, or (b) a direction, architecture or interface choice or change. Do not stop to ask: choose, continue, and report it.',
    'Also report the decisions you made in this attempt as decisions, in that same object: [{"question":string,"chose":string,"alternatives":[{"option":string,"why_not":string}],"because":string,"scope":string,"kind":string,"importance":string}]. A decision is (a) a question you would have stopped to ask the human in an interactive session, with options, or (b) a direction, architecture or interface choice or change. Do not stop to ask: choose, continue, and report it.',
  ],
  [
    'undo.how names what to change back: the files or fields (for example: restore the retry loop in src/x.ts), or a command when one applies; git revert only fits right after the change lands, so do not rely on it.',
    "When reverting the commit would not take a decision's effect back (a migration already run, a message sent), say so in because.",
  ],
  // The person, 2026-12-26 (「都按你的建议走。这一轮批准改写所有必要的判据」, Orca tester issue 821): what changed is read from git, so the
  // agent is not asked for a file list, a diff or a completion status; it says in one field what it left undone.
  [
    'Return either a complete object with {"changedFiles": string[], "diffPatch": string, "commandOutputs": string[], "stdoutStderrLog": string} or a partial object that also includes {"completionStatus": "partial", "failureType": "timeout" | "error", "failureMessage": string}.',
    'Return an object with {"commandOutputs": string[], "stdoutStderrLog": string}. ccloop reads what you changed from git: do not list files or copy a diff.',
    'Only when part of the goal is left undone, add "unfinished": string, saying what is left and why. The required checks still judge what you delivered.',
  ],
  [
    "If you cannot run a command (for example it needs approval), do not report partial or error for that reason; deliver your changes and say in stdoutStderrLog which commands you could not run.",
    "If you cannot run a command (for example it needs approval), that alone is not unfinished work; deliver your changes and say in stdoutStderrLog which commands you could not run.",
  ],
  ["If the attempt is interrupted, preserve any recognizable partial artifacts in those fields."],
];

export async function currentExecutorPromptGolden(): Promise<string> {
  const lines = (await readFile(new URL("golden-2a2ae53/executor-prompt.txt", import.meta.url), "utf8")).split("\n");
  for (const [before, ...after] of EXECUTOR_PROMPT_REPLACEMENTS) {
    const at = lines.indexOf(before);
    if (at < 0 || lines.lastIndexOf(before) !== at) throw new Error(`golden-2a2ae53 executor prompt: replaced line not found exactly once: ${before}`);
    lines.splice(at, 1, ...after);
  }
  return lines.join("\n");
}
