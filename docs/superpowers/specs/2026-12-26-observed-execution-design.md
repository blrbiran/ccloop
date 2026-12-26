# What an attempt changed is read from git, not from the agent's answer

Date: 2026-12-26. Orca tester issue #821. Direction approved by the person on 2026-12-26 ("都按你的建议走"), with approval in
the same message to rewrite every criterion this needs and to make the paid runs it needs.

## 1. Problem

The execute answer asks the agent for three things ccloop can know better itself: `changedFiles`, `diffPatch`, and whether
the attempt is complete (`completionStatus` + `failureType` + `failureMessage`).

- An answer that contradicts itself loses a finished attempt: `completionStatus: "partial"` without the other two fields is
  `claude-execute-partial-incomplete` (#821). Of 6 partial reports in 86 paid Orca runs, 3 said only that the diff could not
  be written into the answer.
- The path policy trusts the report. Reproduced 2026-12-26 with a scripted agent that wrote a denylisted `.env` and did not
  list it: the run ended `succeeded` and published `.env`; listed, it is `blocked_waiting_human`. (Orca's harvest bound
  is a second line, after the run is spent.) Only the omp adapter reads git.
- Copying the patch costs output tokens: in 29 local attempts it is 53 % of the bytes of the agent's answers (83,769 of
  159,397).

## 2. Design

**The agent answers what only it knows; ccloop observes the rest, once, for every adapter.**

### 2.1 The execute answer

`{commandOutputs, stdoutStderrLog, unfinished?, taskResult?, decisions?, debug?, flow?}`.

`unfinished` is one optional string: what the agent could not finish and why. One field cannot contradict itself. It becomes
the existing internal partial result (`completionStatus: "partial"`, `failureType: "error"`, `failureMessage: <text>`), so
everything behind the decoder keeps its behaviour: with changes in the worktree the attempt goes to verify; with none it
fails with that text. A blank `unfinished`, or null (codex's strict schema requires every field), reports nothing.

- Prompts (shared executor prompt, omp system prompt), the claude runner's JSON schema and codex's wire schema ask for this
  shape only.
- **The decoder still accepts the earlier shape** (`changedFiles`, `diffPatch`, the partial triple). Saved results are
  replayed from the original answer bytes and compared by the hash of their decoded form (`normalizedExecutionHash`), and
  an attempt that ended before an upgrade must stay recoverable after it. The two reported fields become optional and decode
  to the same bytes as before; `EXECUTION_NORMALIZER_VERSION` is unchanged. The controller overwrites them (§2.2), so an
  agent that still reports them changes nothing.
- The claude runner's `partialExecutionRuleBroken` goes: its schema can no longer express the contradiction, and the adapter's
  decoder judges the answer as it does for the other two.

### 2.2 The observation

`src/controller/worktreeChanges.ts`, one function used for the primary worktree and for each extra one:

`observeWorktree(path, startSha) -> { headMoved, changedPaths } | null` -- today's `observeExtraWorktree`: tracked changes
against the start commit, committed ones included, plus untracked paths that are not ignored.

`readPatch(path, startSha, untracked)` -- the text diff against the start commit, new files included, through a temporary
index (`git add -N` on a copy, `git diff`), so nothing is written to the attempt's index. At most 64 KiB, cut at a line, with
a last line that says so: the patch is evidence for a reader (`diff.patch`, the verifier's prompt), while the attempt's
commit is what is published. Largest agent-written patch measured: 8,279 bytes. A failure to read it is an empty patch.

runLoop applies it at one place, right after an execute phase returned a result and before anything reads that result:
`execution = { ...answer, changedFiles, diffPatch }`. The internal `ExecutionResult` and `execution.json` keep their shape, so
Orca and saved archives read what they read today.

- A worktree git cannot read is not "no change": the attempt stops at the human gate `diff unobservable`, as an extra
  worktree does, and the worktree is kept.
- A result continued from an archive (`recovery`) takes its paths from the verified candidate (`actualChangedPaths`), as now,
  and keeps the patch of its own answer if it had one.
- `judgeAttemptPaths` judges observed paths. `withObservedMisses` no longer re-reads the worktree: its scopes are the
  observation.

### 2.3 What disappears

- omp: its own observation, the difference file `changed-files-difference.json` (no reader), `observedChangedPaths`.
- claude runner: reading the patch and the file list for the partial it builds after a stop. It keeps the check that the
  worktree is dirty, because a stop with nothing changed is an error and not a partial.
- `policy/handoffOutput.ts`: it removed handoff files an agent listed; they are outside the worktree and are never observed.
- `exhaustedCompletion`: the hash comparison leaves out the two observed fields on both sides. (For omp it refused every
  attempt whose report differed from git.)

## 3. Invariants and the observation that fails without each

- I1 A denylisted path changed and not reported is gated. (§1's probe, for the shared controller: red on main.)
- I2 For each adapter, an answer without `changedFiles`/`diffPatch` is accepted and `execution.json` and `diff.patch` hold
  what git shows, a new file included.
- I3 `unfinished` with changes goes to verify; without changes the run fails with its text; blank or null is complete.
- I4 An answer in the earlier shape decodes to the same bytes and hash as before; what it reports does not change the paths
  judged or stored.
- I5 A commit made by the agent is part of the observed change.
- I6 A patch over the limit is cut and says so; `changedFiles` stays complete.
- I7 The attempt's index and status are the same before and after the observation.
- I8 A worktree that cannot be read is gated, not treated as unchanged.

## 4. Criteria that change

The scripted test adapter now performs its script: `execute` writes each path its frame lists and the test did not already
change, so criteria about what follows an execution keep their text. Rewritten (person's approval of 2026-12-26, each names
it in the test): the claude schema and prompt goldens that spell the old answer; the refusal of an incomplete partial
(#821, now accepted as `unfinished`); omp's difference file; the runner partial's patch contents (moved to the
observation's own test); the handoff-output exemption.

## 5. Cost and risk

- One attempt pays about five short git commands. The answer loses the copied patch.
- `maxFilesTouched` counts files an agent left behind and did not mention (build output that is not ignored). omp has
  behaved this way since Orca #111, and Orca's harvest bound counts the same set.
- An attempt's patch now always reaches the verifier; the 64 KiB cap bounds its prompt.
- Orca needs a repin; its reader is unchanged. Rollback is the previous pin: archives written by either version are read by
  both, except that the older decoder refuses an answer in the new shape when it replays a saved result.
