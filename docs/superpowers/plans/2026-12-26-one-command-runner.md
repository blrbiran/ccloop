# Plan: one runner for every command in a worktree

Orca session `1eec4433`, 2026-12-26. Spec: `../specs/2026-12-26-one-command-runner-design.md`.

1. `src/controller/worktreeCommand.ts`: take `runOne` out of `setupCommands.ts` (R1-R7); `setupCommands.ts` passes its log as the sink. Check: `setupCommands.test.ts`, `setupRunLoop.test.ts`, new `worktreeCommand.test.ts` (acceptance 2, 5).
2. `src/controller/checkRun.ts`: `runCheck` and the two-ended output buffer; `intermittentChecks.ts` takes `CheckRun` from it and honours `incomplete`. Check: new `checkRun.test.ts` (1, 7).
3. `runLoop.ts`: one check function per attempt; delete `checkRunner` and `runSavedResultCheck`; wait for the check in flight. Check: `verifySavedResult`, `ompVerificationOnlyRecovery`, `savedResultRecovery.native`, `requiredCheck*`, intermittent suites (3, 8).
4. `worker.ts` (a check is not refused by a latched handoff) and `stopProof.ts` (what counts). Check: `phasesCompleted.test.ts` and a worker-level handoff test (4, 6).
5. Mutations in a clone; `npm test`; merge; push; re-pin Orca (9).
