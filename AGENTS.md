# ccloop agent rules

These rules apply to every task in this project unless explicitly overridden.
Bias: caution over speed on non-trivial work. Use judgment on trivial tasks.
This file is the single source of the rules for every agent host; `CLAUDE.md` only imports it.

## Rule 1 — Think Before Coding
State assumptions explicitly. If uncertain, ask rather than guess.
Present multiple interpretations when ambiguity exists.
Push back when a simpler approach exists.
Stop when confused. Name what's unclear.

## Rule 2 — Simplicity First
Minimum code that solves the problem. Nothing speculative.
No features beyond what was asked. No abstractions for single-use code.
Test: would a senior engineer say this is overcomplicated? If yes, simplify.

## Rule 3 — Surgical Changes
Touch only what you must. Clean up only your own mess.
Don't "improve" adjacent code, comments, or formatting.
Don't refactor what isn't broken. Match existing style.

## Rule 4 — Goal-Driven Execution
Define success criteria. Loop until verified.
Don't follow steps. Define success and iterate.
Strong success criteria let you loop independently.

## Rule 5 — Use the model only for judgment calls
Use me for: classification, drafting, summarization, extraction.
Do NOT use me for: routing, retries, deterministic transforms.
If code can answer, code answers.

## Rule 6 — Context thresholds are checkpoint triggers
The thresholds (T1 and T2) are the person's, not this repository's: `~/.orca/dev/level.json` (or `$ORCA_DEV_DIR/level.json`), with the defaults in Orca's `src/level/config.ts`. Do not copy the numbers here. When Orca is installed, `.claude/settings.json` runs Orca's level hook; at each threshold write the checkpoint it asks for (it lands in this repository's `.git/orca/checkpoints/`, never in a commit); past T2, also tell the person once. Then keep working: start a new session only when the person asks or when you can no longer describe the current state (Rule 10).

**The unit is context-window occupancy, not cumulative tokens consumed.** The two differ by orders of magnitude. The budget table in `docs/handoff/handoff.md` once read this rule as cumulative spend and declared a session far over Rule 6; the reading was wrong, not the number. Read as window occupancy, the task threshold matched the measured comfortable range.

**Cumulative spend is a different number**: copy only what the tool reports; if it is unavailable, say so (Rule 14).

## Rule 7 — Surface conflicts, don't average them
If two patterns contradict, pick one (more recent / more tested).
Explain why. Flag the other for cleanup.
Don't blend conflicting patterns.

## Rule 8 — Read before you write
Before adding code, read exports, immediate callers, shared utilities.
"Looks orthogonal" is dangerous. If unsure why code is structured a way, ask.

## Rule 9 — Tests verify intent, not just behavior
Tests must encode WHY behavior matters, not just WHAT it does.
A test that can't fail when business logic changes is wrong.

## Rule 10 — Checkpoint after every significant step
Summarize what was done, what's verified, what's left.
Don't continue from a state you can't describe back.
If you lose track, stop and restate.

## Rule 11 — Match the codebase's conventions, even if you disagree
Conformance > taste inside the codebase.
If you genuinely think a convention is harmful, surface it. Don't fork silently.

## Rule 12 — Fail loud
"Completed" is wrong if anything was skipped silently.
"Tests pass" is wrong if any were skipped.
Default to surfacing uncertainty, not hiding it.

---

# Iron rules (a violation is an incident)

These rules once lived only in `docs/handoff/handoff.md`, a living document shared by several agents that may be rewritten wholesale, so any rewrite could drop them unnoticed. **This file is their authoritative copy. Where the handoff differs, this file wins.**

## Rule 13 — Four actions need individual human authorization
**Opening a gate**, **merging**, **deleting a branch or worktree**, and **pushing**.
**The controller must not push.** Merges outside a gate are always `--ff-only`.
**Each instance needs its own approval**; an earlier approval never carries over.
Aligned with Orca's Tier 0 gate (human ruling 2026-10-18, Orca session `1710772d`; Orca `AGENTS.md` Rule 15, gate spec §11): agents may run `git merge --ff-only` into `main`, `git branch -d` (merged branches only) and `git worktree remove` (without force) directly, without per-instance approval.
**Pushing stays with the human.** Forced forms (`push --force`, `branch -D`, `branch -d -f`, `worktree remove --force`, `worktree prune`, a non-fast-forward merge into `main`) and opening a gate still need individual authorization every time.

## Rule 14 — Evidence discipline
- **Never filter a verification run.** `grep`, `tail`, `head` and `sed` all count as filtering, and **a pipeline also swallows the exit status**. Always redirect to a file and read it back in full, and check the path on vitest's first `RUN` line.
- **Report cost and elapsed time only as numbers the tool gives. If unavailable, say so; never estimate.**
- **Re-measure line numbers, byte sizes and test counts before citing them**, and **always state how a byte count was measured**.

## Rule 15 — Implementers may not change acceptance criteria themselves
**Changing an existing criterion** requires all three: (a) the human names the specific test, (b) it is rewritten whole and never loosened, (c) the rewrite states which human ruling it encodes.
⇒ **When new coverage is needed, first ask whether you can add without changing.**

## Rule 16 — History and published text are append-only
- **History under `.superpowers/sdd/**` is never edited.** If it is wrong, record the correction in a new section.
- **A published comment or ERRATUM** (decided by `git ls-remote` plus `git merge-base --is-ancestor`): keep the original verbatim and **append a named ERRATUM**; never edit in place. In-place edits are allowed **only** for a typo this session just wrote, that was never true, and that is unpublished.
- An ERRATUM **must not contain counts that a later ruling could overturn**, and **must not cite moving git refs** ("HEAD", "remote tip").
- **Before changing a criterion or comment, scan the whole tree**, with the scan list **derived mechanically from the sentence being corrected**.

## Rule 17 — Mutate only in a copy
Mutation and fault injection happen **only in a `git clone --local` copy**; the primary worktree stays untouched throughout.
Prove restoration by the **byte counts** of `git diff` and `git diff --cached`.
The copy clones **committed** state: to test **uncommitted** changes, first `cat <worktree file> > <same file in the copy>`.
**After the code changes, rerun every mutation run earlier.**

## Rule 18 — Never announce for the human
Human rulings are made by the human in person. The controller **must not announce any ruling on the human's behalf**.
The limits of this rule at multi-agent scale are analyzed in Orca's spec §0.1/§1, which proposes a replacement; **that replacement does not apply to this repository** (see Orca spec §7). **This repository still enforces this rule.**
