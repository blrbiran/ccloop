// The --json-schema the claude phase runner sends for execute (spec 2026-12-26-observed-execution-design.md §2.1; the person's
// approval of 2026-12-26 to rewrite the criteria). The argv goldens were captured with the schema before it, which also asked
// for changedFiles, diffPatch and a completion status; they stay as captured, and this one value replaces theirs.
const text = { type: "string" };
export const CLAUDE_EXECUTE_SCHEMA = JSON.stringify({
  type: "object",
  properties: { commandOutputs: { type: "array", items: text }, stdoutStderrLog: text, taskResult: {}, decisions: {}, debug: {}, flow: {}, unfinished: text },
  required: ["commandOutputs", "stdoutStderrLog"],
  additionalProperties: false,
});

export function withExecuteSchema(argv: string[]): string[] {
  return argv.map((arg, i) => argv[i - 1] === "--json-schema" ? CLAUDE_EXECUTE_SCHEMA : arg);
}
