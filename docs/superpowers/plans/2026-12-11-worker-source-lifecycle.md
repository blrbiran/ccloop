# Worker Source Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep source ownership enforced after handoff and before worker publication.

**Architecture:** A single observer checks ownership while the run is owned. Two worker branches use the same request cutoff, source guard and seal. Cancel only the next sleep at teardown, not any durable work.

**Tech Stack:** Node 22, TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-11-worker-source-lifecycle-design.md` including independent review disposition.

## Global Constraints

No protocol, durability, evidence ordering or usage-policy change. Keep `STEADY_POLL_MS` and `SOURCE_GONE_EXIT_GRACE_MS`. Do not rewrite existing criteria. Build/gate from the candidate, mutate only in a local clone. No real provider.

## Review Focus

- Late/pending handoff reply cannot replace a latched request or change deadline classification: use the W8/W10 handoff witnesses plus inspect the ordered cutoff.
- Original inode restored after observing loss: the held-call witness must still reject and preserve original bytes.
- Original directory replaced before a call returns: an independent poll barrier prevents the observer from masking a missing publication check.
- Nonresponsive phase: retain the existing real-process delayed-exit test and observe the CLI uses exit status 1 as soon as loss is detected.
- Error/seal failure cannot make a foreign root look like a successfully sealed run: check every write on error, normal seal and fallback in review; the test replacement must be writable.

### Task 1: Retire the branch-specific handoff teardown

**Files:** `src/control/{worker,singleCall}.ts`, `tests/control/singleCall.test.ts`.

**Interfaces:** `SingleCallHooks.assertSourceOurs(): Promise<void>` is supplied by `runControlWorker`; its sticky error is `control-source-dir-gone`. The shared private `settleRequest(): Promise<HandoffRequestV1 | null>` closes only handoff reading. The shared private `seal(): Promise<void>` checks source identity first.

- [ ] Add two tests in `singleCall.test.ts`: `refuses to publish a single call into a replaced source between polls` (hold an in-flight request read outside the target root, replace the root before returning a completed adapter answer, then observe refusal and no added bytes); `keeps observing source loss after it latches a handoff` (wait for its real abort signal, replace, observe loss while the adapter is still held, restore, release, assert refusal and no new outcome).
- [ ] Run `./node_modules/.bin/vitest run tests/control/singleCall.test.ts --minWorkers=1 --maxWorkers=1 -t 'a replaced source between polls|after it latches a handoff'`. Both tests must intentionally fail on the old behavior, not an unhandled rejection or a setup failure.
- [ ] Implement the interfaces above, retain the original explicit registration/phase handoff checks, and guard direct worker-owned publication transitions. Wake and join the observer in `finally`; set the CLI's exit status on source loss without delaying the configured hard exit while other handles are live.
- [ ] Run focused gates for `singleCall`, `workerExitOnSourceGone`, and `workerExitOnFailure`; run typecheck and the normal affected gate. In local clones, independently omit post-latch identity observation and the pre-first-single-call-write guard; each must turn its named new witness red. Confirm both clone diffs empty after restoring.
- [ ] Independently review and commit the final diff; fast-forward only after the frozen candidate gate, then re-run from main. Do not change the Orca pin as part of the worker diff.
