// A scripted run whose execute changes what its frame lists. What an attempt changed is read from git (spec
// 2026-12-26-observed-execution-design.md §2.2), so a frame that only claims a change has made none.
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ScriptedAdapter } from "../src/runtime/scriptedAdapter.js";
import type { AttemptContext, ExecutePhaseResult, ExecutionResult } from "../src/runtime/types.js";

let edits = 0;

export class ScriptedAgent extends ScriptedAdapter {
  override async execute(context: AttemptContext): Promise<ExecutePhaseResult> {
    const { changedFiles, diffPatch: _said, ...answer } = (await super.execute(context)) as ExecutionResult;
    for (const path of changedFiles) {
      const file = join(context.worktreePath, path);
      await mkdir(dirname(file), { recursive: true });
      await appendFile(file, `// scripted edit ${++edits}\n`);
    }
    return answer;
  }
}
