# What an attempt changed is read from git, not from the agent's answer

Date: 2026-12-26. Orca tester issue #821. Direction approved by the person on 2026-12-26 ("都按你的建议走"), with approval in
the same message to rewrite every criterion this needs and to make the paid runs it needs. Revised the same day after an
independent review (15 findings, all taken in; it ran the first draft's archive and `add -N` claims and refuted both).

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

`{commandOutputs, stdoutStderrLog, unfinished?, taskResult?, decisions?, debug?, flow?}`: `ExecuteAnswer`, what an adapter
returns. `ExecutionResult` is that plus `changedFiles` and `diffPatch`, which only the controller adds.

`unfinished` is one optional string: what the agent could not finish and why. One field cannot contradict itself. The decoder
makes it the existing internal partial (`completionStatus: "partial"`, `failureType: "error"`, `failureMessage: <text>`):
with changes in any of the attempt's worktrees the attempt goes to verify and the checks decide; with none it fails with that
text. Blank, null (codex's strict schema requires every field) or absent reports nothing.

- Prompts (shared executor prompt with its handoff and multi-repo lines, omp system prompt), the claude runner's JSON schema
  and codex's wire schema ask for this shape only.
- The live decoder checks the two required fields and refuses unknown keys; nothing else in the answer can cost the finished
  work. `changedFiles` and `diffPatch` are dropped. A partial outcome in the earlier shape stays one. A list of strings in
  `unfinished` is its lines, "none" and the like are blank, and any other type reports nothing.
- The claude runner's `partialExecutionRuleBroken` goes: its schema can no longer express the contradiction.

**Saved results are replayed by the decoder that captured them.** `strict-execution-v1` and codex's earlier wire schema stay,
frozen, read only by `savedResultRecovery.ts`; captures made from now on name `execute-answer-v2`. So an archive that was
refused by the old decoder is still refused the same way (`execution-without-final-v1` depends on that), and one that was
accepted keeps its hash.

### 2.2 The observation

`src/workspace/worktreeTree.ts`:

`observeWorktree(path, startHead) -> { headMoved, changedPaths, tree } | null`. The worktree is written as a Git tree through
a copy of its index (`git add -A`, `write-tree`), exactly as setup's record is (`setupTree.ts`, whose helpers it uses), and
compared with `startHead` by `diff-tree --no-renames`. That tree is what `publishAttemptCommit` would commit, so the paths
judged are the paths published. The attempt's own index is not written, not even its stat cache. Used for the primary
worktree and for each extra one.

`readPatch(path, startHead, tree)`: `diff-tree -p` between the two, with colour, external diffs, textconv and prefix settings
fixed; read as a stream and cut at a line at 32 KiB, with a last line that says so. The patch is evidence for a reader
(`diff.patch`, the verifier's prompt); the attempt's commit is what is published. Largest agent-written patch measured: 8,279
bytes. If a denylisted path changed, no patch is read: `diff.patch` says that and holds no content. A failure to read it is
an empty patch.

The copied index keeps the original's time. Git reads a file again when its entry is not older than the index, and a copy
with a later time loses that: an edit of the same size, made in the second of the checkout, was missed in 11 of 12 tries and
in none with the time kept. `attemptRecord`, `materialize` and `resultRepository` copied it the same way; all share one
function now.

`startHead` is the worktree's HEAD recorded unconditionally when the attempt starts, before setup.

Applied at one place in runLoop, right after execute returned and before anything reads its result:

| execute ended | the worktree reads | then |
|---|---|---|
| with an answer | yes | `{...answer, changedFiles, diffPatch}`; every later rule as before |
| with an answer | no | tokens settled; `blocked_waiting_human`, `diff unobservable`; worktree kept |
| with an answer after a time or token stop | no | as a stop without an answer (`exhausted`, recovery record says `unknown`) |
| with an answer, handoff requested or its deadline passed | no | the handoff boundary, no execution written |
| without an answer | either | as before; the recovery record's paths come from the same observation |

- A result continued from storage (a saved result, or a paused run resumed at verify) keeps its stored patch; its paths are
  the stored ones and those observed.
- **After verify, before the decision, the paths are observed and judged again.** A check or the verifier may have written a
  file, and the commit takes it. Extra worktrees already worked this way.
  Only an approved attempt is judged again: a rejected one lands nothing, and coverage output left by its checks must not
  take its retry away. What is judged is the tree that is published, so a file verify removed is not counted. The stored execution is what execute left; the commit holds what verify left as well.
- **Commits an agent made are folded into its change.** The attempt's start is kept in the worktree's private ref
  `refs/worktree/ccloop-start`; after execute, before a publish and before a dead worker's worktree is recorded, HEAD goes
  back to it. Otherwise a denylisted file committed and deleted again stays in the published history, and one committed
  before a pause is never judged after the resume. Extra worktrees keep their human gate for a moved HEAD.
- `judgeAttemptPaths` takes observations only. `withObservedMisses` no longer reads the worktree again.

A nested repository appears as its gitlink path. One without a commit makes `git add -A` fail, here as in the publish: gated.

### 2.3 What disappears

- omp: its own observation, `changed-files-difference.json` (no reader), `observedChangedPaths`. Its refusal of a moved HEAD
  stays: it is a rule about omp, not an observation.
- claude runner: reading the patch and the file list for the partial it builds after a stop. It keeps `git status`: a stop
  with nothing changed is an error with that stop's cause and not a partial. Known limit, as today: an agent that committed
  everything and was then stopped looks clean to it.
- `policy/handoffOutput.ts`: it removed handoff files an agent listed; they are outside the worktree and are never observed.
- `exhaustedCompletion` compares the decoded answer without the two observed fields. (For omp it refused every attempt whose
  report differed from git.)

## 3. Invariants and the observation that fails without each

- I1 A denylisted path changed and not reported is gated, whether execute or verify wrote it; its content is not stored.
- I2 For each adapter, an answer without `changedFiles`/`diffPatch` is accepted and `execution.json` and `diff.patch` hold
  what git shows, a new file included.
- I3 `unfinished` with changes, in an extra worktree too, goes to verify; without changes the run fails with its text; blank
  or null is complete.
- I4 What an answer in the earlier shape reports does not change the paths judged or stored. A `strict-execution-v1` archive
  replays to the same status and hash as before, refused ones included.
- I5 A commit made by the agent is part of the observed change; the published commit's parent is the attempt's start.
- I6 A patch over the limit is cut and says so; `changedFiles` stays complete.
- I7 The bytes of the attempt's index are the same before and after the observation.
- I8 An edit of the same size made in the second of the checkout is observed.
- I9 A worktree that cannot be read follows §2.2's table and never stores an empty list as an observation.

## 4. Criteria that change

A test's scripted execution writes the paths its frame lists before it returns (`tests/` wrapper; `ScriptedAdapter` is product
code and stays as it is), so criteria about what follows an execution keep their text. Rewritten (person's approval of
2026-12-26, named in the test): the claude schema and prompt goldens that spell the old answer; the refusal of an incomplete
partial by the claude runner; omp's difference file; the runner partial's patch contents; the handoff-output exemption; the
schema a new codex call is given.

## 5. Cost and risk

- Two observations per attempt: 14,000 new files take about 1 s each, an ordinary worktree tens of milliseconds. The answer
  loses the copied patch.
- `maxFilesTouched` counts files an agent left behind and did not mention (build output that is not ignored). omp has
  behaved this way since Orca #111, and Orca's harvest bound reads the same commit.
- An attempt's patch now always reaches the verifier; the 32 KiB cap bounds its prompt.
- Orca needs a repin; its reader is unchanged, since `execution.json` and `diff.patch` keep their shape. Rollback is the
  previous pin; a result captured as `execute-answer-v2` is then refused by name and the attempt is run again.

## 6. Second review (2026-12-26, independent, of the code)

Taken: agent commits (two ways past the path policy), tokens lost when a handoff deadline met an unreadable worktree, the
empty patch of a recovered result, the lost retry, and the answer's strictness: only `commandOutputs` and `stdoutStderrLog` are
checked, since a slip in the rest must not cost finished work. Not taken: publishing the judged tree itself instead of staging again; what
it would close is a process still writing after verify, and Orca judges the landed commit once more.
