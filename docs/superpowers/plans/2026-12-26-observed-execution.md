# Observed execution: plan

Spec: `docs/superpowers/specs/2026-12-26-observed-execution-design.md`. One branch, one landing: the answer's shape, the prompt
and the reader cannot be landed apart.

1. `workspace/worktreeTree.ts`: observation, patch and index copy, moved out of `setupTree.ts`. Check: I5-I8.
2. `ExecuteAnswer` (what an adapter returns) apart from `ExecutionResult` (with what git shows). Check: `tsc`.
3. The new wire shape and prompts for codex, claude and omp; `execute-answer-v2` beside the frozen `strict-execution-v1`.
   Check: the prompt and argv goldens, the normalizer's replay cases, the saved-result criteria.
4. runLoop observes once after execute and once after verify, and judges paths from that alone. Check: I1-I4, I9.
5. Remove what this replaces: omp's own observation and difference file, the claude runner's patch reader,
   `policy/handoffOutput.ts`. Check: no import is left.
6. Mutate each new branch in a local clone; run the full suite; one paid run for each agent; then land, push and repin Orca.
