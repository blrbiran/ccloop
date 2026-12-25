# Operations

[Back to the quickstart](../README.md)

## Starting a run

```bash
node dist/cli.js run \
  --contract        /abs/path/to/contract.json \
  --run-dir         /tmp/ccloop-runs/task-1 \
  --agents          /abs/private/agents.json \
  --agent-selection /abs/private/selection.json
```

All four flags are **required**, with no defaults. `--agents` is the agents table (which CLIs are installed, where, at
what version); `--agent-selection` is this run's agent and model together with its `configHash`. See [agent setup](reference.md#the-agents-table-and-the-selection-file) for both files.

`run --agents` **freezes** the validated selection into `<runDir>/agent-selection.json` (`0600`; it refuses an existing
one and never overwrites). Afterwards `resume` and `sweep` take no `--agent-selection`: they rebuild the adapter from
that frozen selection against the **then-current** agents table. A changed configuration for that selection (kind,
`configDir`, the kind's own fields, or the selection; the hash no longer matches) or an upgraded CLI (version drift) is
refused before the run directory is touched.

⚠️ `--run-dir` must be **clean**: if it already holds `loop-state.json`, `events.jsonl` or a non-empty `worktrees/`,
`run` exits with an error; a leftover `agent-selection.json` (for example from a `run --agents` that froze it and then
failed) is refused too, exit 1, code `agent-selection-exists`. V1 cannot re-initialise an existing run — use `resume`.

## Resuming a run

```bash
node dist/cli.js resume \
  --run-dir /tmp/ccloop-runs/task-1 \
  --agents  /abs/private/agents.json
```

No `--agent-selection` (the run's frozen copy is used; a directory without one — not started by `run --agents` — is
refused) and no `--contract` (the contract already sits in the run directory). Checks run in order, and any failure
refuses:

- The lease is still fresh (its owner is renewing it) ⇒ refused.
- The run directory is a control run in an Orca control store (`<dir>/run` with a sibling `control/`) ⇒ refused; Orca
  recovers those itself.
- A run in `verify-saved-result` mode is refused (`saved-result-controller-resume-required`); its controller continues
  it.
- A run without `owner-transfer.json` (the process was killed; nobody handed over) whose state is resumable
  (planning / executing / verifying): **first** confirm the old owner process is dead. A live owner, or one that cannot
  be shown to be dead, is refused — and at that point **no process group has been reaped**.
- Claude / codex process groups registered by the run that have not ended (on both paths, with or without a transfer):
  reap (terminate) them; a group that cannot be reaped or identified is refused, and the refusal names the call
  directory at fault. Each reaped group records an `orphan_process_group_reaped` event.
- Once reaping succeeds, a run without a transfer has `resume` write its own owner-transfer and reconciliation records
  and take over (`owner_crash_adopted`, then `resume_adopted`). A run that already has a transfer skips this step and
  the owner-liveness check; only the lease matters.
- Then as always: the eight continuation-eligibility checks, the claim, and the loop continues.

What Ctrl-C does: one Ctrl-C (or SIGTERM) lets the loop stop at the next phase boundary, then releases the lease and
exits; a second Ctrl-C exits at once with code 130 without releasing the lease. Either way, a resumable run can be
adopted by `resume` once its process is gone and the lease has expired (`kill -9` behaves the same). The claude runner
exits on its own about 5 seconds after its parent dies (codex has no such guard); a process group still left over is
reaped by `resume`. No test pins the single-Ctrl-C lease release.

## Listing runs

```bash
node dist/cli.js ls /tmp/ccloop-runs           # a table for a person
node dist/cli.js ls --json /tmp/ccloop-runs    # machine-readable: {schemaVersion:1, rows:[...]}
```

Every row is an **observation**, not a verdict. The consistency notice in the header is part of the contract:

> The fields in one row are independent observations and do **not** form a consistent snapshot; `eligibleForContinuation`
> is an observed field, **not** the conclusion "this run can be continued".

Take that sentence seriously when reading `ls`: it is the design, not a disclaimer.

## Sweeping runs

```bash
node dist/cli.js sweep \
  --root     /tmp/ccloop-runs \
  --agents   /abs/private/agents.json \
  --max-runs 5
```

Each picked run builds its adapter from **its own** frozen `agent-selection.json`, so one sweep may continue runs of
different agents.

- `--max-runs` must be a **literal positive integer** (`1e3` and `2abc` are refused; no forgiving parse). It is the
  person's ceiling for this sweep.
- It bounds the **number of runs entered**, not attempts: each run still has its own contract's `maxAttempts`.
- Two kinds of candidate. (a) `eligibleForContinuation` is observed as `true` in `owner-transfer.json`; the banner
  counts only these as before. (b) A run killed outright: no `owner-transfer.json`, state `planning` / `executing` /
  `verifying`, and `leaseAffirmedAt` older than `LEASE_TTL_MS` (`null` does not count; Orca control runs do not count).
  For (b), when K > 0, one extra line is printed: `sweep: <K> run(s) under <root> have no owner-transfer.json, a
  resumable status and an expired lease (observed fields; each is resumed only if its owner is confirmed dead)`. (b) is
  only a filter over observed fields; whether the owner is really dead is decided by `resume`, which refuses if it is
  alive.
- The order is fixed: read the agents table first (unreadable ⇒ exit 1, no run scanned), then scan, then print the
  banner, then build adapters one run at a time (a run whose adapter cannot be built reports `refused`).

## Unlocking a run

```bash
node dist/cli.js unlock /tmp/ccloop-runs/task-1                       # deletes only a lock it can prove dead
node dist/cli.js unlock /tmp/ccloop-runs/task-1 --force --expect <sha256>
```

`--force` **requires** `--expect <sha256 of the lock file>`; the argument parser enforces this (a "force without a
digest" state cannot be expressed). The reverse is refused too: `--expect` without `--force` is an error, never silently
ignored.

Every refusal exits 1 (fail closed).

## Inspecting agents

```bash
node dist/cli.js agents detect [--home <dir>] [--path <PATH>]
node dist/cli.js agents validate /abs/private/agents.json
node dist/cli.js agents models --agents /abs/private/agents.json --installation <id> [--refresh]
```

`detect` looks for codex, claude and omp on PATH and in the usual install locations and prints a draft table to stdout
only (it writes no file; `candidates` lists what it saw and refused to pick). `validate` probes every installation's
version and exits 1 if any entry drifted. `models` lists one installation's model catalog (a miss or a failed probe is
printed on stderr as `ccloop-agent-catalog: …`).

## Stopping a running loop

`SIGINT` / `SIGTERM`:

- **First**: set the stop flag; the loop exits cleanly at the **next boundary**, with state and evidence fully on
  disk.
- **Second**: exit immediately with code `130`.

Both signals share one counter, so the common escalation "Ctrl-C, then kill" really reaches the second level.

## The run directory

After a run finishes, the run directory looks like this (`agent-selection.json` is written by `run --agents`):

```
<runDir>/
├── loop-contract.json      # a copy of the contract — so resume needs no --contract
├── agent-selection.json    # the selection run --agents froze (0600) — resume/sweep rebuild the adapter from it
├── loop-state.json         # state-machine snapshot (atomic write)
├── owner-record.json       # ownership: epoch, process instance id, last lease renewal
├── owner-transfer.json     # only when ownership was handed over
├── intermittent-check-base.json   # only under verification.intermittentChecks: the run base the change is read against
├── events.jsonl            # append-only event stream, one event per line
├── attempts/
│   └── 1/
│       ├── plan.json           # plan phase output
│       ├── execution.json      # execute phase output
│       ├── verify.json         # verify phase output (approved / evidence; checkOutcomes when a check was judged)
│       ├── diff.patch          # patch supplied by the execution adapter
│       ├── commits.json        # every published attempt commit, primary first (multi-repo runs)
│       ├── dirs.json           # each extra repository's observed changed paths (multi-repo runs)
│       └── stdout-stderr.log
├── run/
│   ├── tool-rules.json         # only when the contract has toolRules
│   ├── <kind>/<attempt>/<phase>/call-*/   # each call's evidence, transcript.jsonl included
└── worktrees/                  # empty after a normal run, see below
```

See [intermittent checks](reference.md#intermittent-required-checks) for `checkOutcomes`.

`events.jsonl` looks like this:

```jsonc
{"type":"loop_planning","at":"…","detail":"run initialized and ready to plan"}
{"type":"attempt_started","at":"…","detail":"attempt 1"}
{"type":"execute_started","at":"…","detail":"attempt 1"}
{"type":"execution_finished","at":"…","detail":"attempt 1"}
{"type":"loop_succeeded","at":"…","detail":"success condition satisfied"}
```

**About `worktrees/`**: each attempt opens a detached worktree at `worktrees/attempt-<n>/` (`git worktree add --detach`
with `context.repoPath` as cwd) and, when the attempt ends, ccloop removes it with `git worktree remove --force`. A
normal run therefore leaves this directory empty; anything left there means an attempt did not finish cleaning up. The
main worktree is never touched (measured: after a run, `git worktree list` in the source repository gains no entry).

### Attempt commits: before the worktree goes away, the work is committed and pinned to a ref

Before `git worktree remove --force`, ccloop runs `git add -A` and commits the attempt worktree, then writes a ref so
the commit stays reachable after the worktree is gone:

```
refs/ccloop/<run-id>/attempts/<n>
```

`<run-id>` is the basename of the run directory and `<n>` matches the `attempts/<n>/` artifact directory. An attempt's
**base is the first parent of that commit**, so to see what an attempt changed:

```bash
git for-each-ref --format='%(refname) %(objectname)' 'refs/ccloop/<run-id>/attempts/'
git diff --name-only <sha>^ <sha>
```

**An attempt that changed nothing still gets a commit** (`--allow-empty`). So "**a ref with an empty diff**" means the
agent did nothing, and "**no ref**" means publishing failed — they are not the same thing, and the latter leaves
`attempt_commit_publish_failed` in `events.jsonl`. **Publishing success records no event**: the ref is the artifact,
and `git for-each-ref` already answers "was it published?"; one more line would only repeat it.

The identity is passed explicitly with `-c user.name=ccloop -c user.email=ccloop@invalid`, never taken from the
environment's git config — a one-off clone or a CI container often has none, and that is exactly where this feature
matters most.

`attempts/<n>/diff.patch` preserves the execution adapter's patch as review evidence. Use the attempt commit for the
actual Git delta, including binary changes. The Claude runner's `readGitDiff` uses Git diff commands without
`--binary`. On error it returns stdout for `code === 1` and an empty string otherwise.

In a multi-repo attempt, each extra repository is committed and pinned the same way under its own key; `commits.json`
lists every published commit, primary first.

**Known costs** (not bugs; the price of this design):

- **Refs accumulate.** One ref per attempt; ccloop **does not** clean them up — deleting a ref is irreversible and needs
  a person's separate authorization. After many runs, `git for-each-ref refs/ccloop/` gets long.
- **The object store grows.** An attempt's changes used to vanish with its worktree; a ref now holds them, so `gc` will
  not collect them.
- **Git-ignored files do not go in.** `git add -A` respects `.gitignore`.
- **Temporary files do go in.** Anything the agent left in the worktree becomes part of that commit. `diff.patch`
  already collected those too, so this is not new, but it is worth knowing.

`RunState` in `loop-state.json`:

```ts
{
  status,               // queued | planning | executing | verifying | one of the five terminal states
  currentAttempt, attemptsUsed, lastTransitionAt,
  waitingOnHuman, stopReason,
  budgetSnapshot: { attemptsRemaining, timeRemainingMs, tokenBudgetRemaining },
  recentFailures: [{ rejectCategory, primaryTargetPaths, failingCommand }]
}
```

The triple in `recentFailures` is a **failure fingerprint**: the loop recognises "stuck in the same place" by it, not
by comparing prose.

## Ownership and leases

Several ccloop processes may see the same run directory at once (two sweeps, or a resume meeting a live run). ccloop
handles it like this:

- **Lease + heartbeat**: the run's owner keeps renewing its lease; only after the heartbeat stops may another process
  take over.
- **owner-transfer lock**: taking over is a cross-process locked transaction (acquire → recover → three renames →
  release), not a "whoever writes first wins".
- **fail closed**: a lock it cannot read makes it throw and stop rather than pretend the lock is dead and delete it.
  `unlock --force` requires a person to supply the lock file's sha256 — **a person confirmed that this lock is that
  lock**.

If you run one run in one process, you never notice any of this. It exists because, under concurrency, quietly stealing
a live run costs data loss.

## Known limits

- **V1 cannot `run` again on an existing run directory** — only `resume`.
- **The contract schema is `.strict()`**: one extra field rejects the whole file. That is deliberate.
- **`ls` reports observations, not conclusions.** Do not read `eligibleForContinuation=true` as "safe to continue".
- **ccloop does not estimate cost.** It records the usage an adapter reports; when there is none it records "not
  available" rather than guessing.
- See [the handoff](handoff/handoff.md) and [its reference by topic](handoff/reference.md) for recorded platform-specific test results and open failures.
