# One runner for every command ccloop runs in a worktree

Orca session `1eec4433`, 2026-12-26, base: `main` at the commit titled `docs(handoff)` of the observed-execution round. Approved in outline
by the human the same day ("都按你的建议走"), with authority to rewrite the criteria this needs. Revised after an independent review of the
first draft; what the review changed is listed in §8.

## 1. What is wrong

ccloop runs three kinds of shell command in an attempt's worktree: setup commands (`setupCommands.ts`), required checks (`runRequiredChecks` in
`runLoop.ts`, `execFile`), and a saved result's checks (`runSavedResultCheck` in `verifySavedResult.ts`). Each has its own code and its own
rules. The one used most, the ordinary required check, is the weakest:

- **W1. A green check is reported red.** `maxBuffer` is 10 MiB for each stream. A check that prints more is killed and rejected, whatever it would have
  exited with. Orca runs the same check with no limit, so the two disagree. A saved-result check has the same limit, on purpose (`exceeded`).
- **W2. An aborted check keeps running.** The abort signals `sh` alone. What it started (a test runner and its workers) goes on, using the CPU,
  ports and the worktree that is about to be removed.
- **W3. Nobody knows it runs.** Its process group is recorded nowhere, so neither the reaping on resume (`reapRunProcesses`) nor the
  stop proof (`proveStopped`) can see it. A run can be proved stopped while its tests are running.
- **W4.** A check that starts a background process that holds the output open does not end until the phase does.
- **W5.** In a saved result's checks, a registration refused because a handoff was latched is caught as a failed check.

W1 and W2 were reproduced with the same call outside ccloop. W3 is from reading the code.

## 2. Design

One module, `src/controller/worktreeCommand.ts`, is the only place that starts a shell command in a worktree. It is what `runOne` in
`setupCommands.ts` does today, taken out, with the output left to the caller:

```ts
runWorktreeCommand(command, {
  cwd, processDir, phase,          // phase: "setup" | "verify-check"
  signal?, limitMs?, onProcessRegistered?,
  onOutput(stream: "stdout" | "stderr", chunk: Buffer): void,
}): Promise<{ kind: "exit"; code; signal; drainCut } | { kind: "timeout"; drainCut }>
```

Rules, now for every command:

- R1. `sh -c <command>`, its own process group, stdin closed, the inherited environment.
- R2. The command waits on a gate (a pipe on fd 3) until its group is in `<processDir>/process.json` and `onProcessRegistered` has accepted
  it. `outcome.json` is written when it has ended.
- R3. **The group does not outlive its controller.** The controller keeps its end of the gate open while the command runs, and one small
  process in the group waits on the other end. When the controller dies, however it dies, the pipe closes and that process kills the
  group. Without it, a shell that ended while something it started lived on leaves a group with no leader, which the reaping refuses to
  touch: every resume would stop until a person killed it.
- R4. An abort or the time limit kills the whole group with SIGKILL. An abort rejects with an `AbortError`. Nothing is recorded or registered
  after an abort.
- R5. The result is taken at the shell's exit, and the group is killed then, so nothing it left in the background outlives it. What was already
  written is still read; pipes that something outside the group holds open are closed after `DRAIN_MS` (2 s).
- R6. What `onProcessRegistered` throws is rethrown as it is. It is the loop's to decide, never a failed command.
- R7. The start time that identifies a process is read again, up to five times, while the group waits on its gate. A busy machine can make
  `ps` miss its one second, and a check must not turn red for that.

The callers:

- **Setup** passes a sink that appends to the capped log, and its limit. Its outcomes, log, markers and tail do not change.
- **Checks**, ordinary and saved-result alike, go through one function in a new module `src/controller/checkRun.ts`:
  `runCheck(command, { cwd, processDir, signal, onProcessRegistered }): Promise<CheckRun>`, where
  `CheckRun = { exit, stdout, stderr, failure, incomplete }`. `exit` is as today (`"0"`, `"1"`, `"signal SIGKILL"`, `"error"`); `failure` is `null`
  for a pass, else the last segment of the evidence (`exit=1`, `signal=SIGTERM`, `error=…`). **Only the exit status decides.** Each stream is kept
  whole up to 10 MiB, today's limit; beyond it the first 1 MiB and the last 9 MiB are kept, with one line in between that says how many bytes
  were left out. A runner prints the first error early and its summary last, so both ends matter. `incomplete` says that something was left
  out, or that the drain was cut; the evidence says it too, and the judgment of an intermittent check then treats the run as one whose
  failing tests could not be read, whatever was parsed from the rest.
- `runRequiredChecks` loses its two ways to run a command and its `checkRunner` parameter; it is given one function that runs a check. That
  function joins the phase's signal and the run's handoff signal, numbers the process directories `attempts/<n>/checks/<k>/` from 1 over
  the whole attempt (re-runs and the extra repositories' checks too), and remembers the check in flight. A phase that ran out of time waits
  for that check to have ended (it was killed; at most `DRAIN_MS`) before the run goes on to settle and clean up.
- Whether a red check is judged by re-running (`intermittentChecks`) was decided by "no `checkRunner`". It is now decided by what it meant: not
  in a saved-result recovery.
- **A handoff that is latched while checks run does not refuse the next check.** The worker's hook refuses a registration so that no
  prompt is sent after the request. A check sends none. It registers, the request is armed, and the run stops where it stops today: after
  verify, or at the request's deadline.
- **The stop proof's guard keeps its meaning.** It refuses a run whose agent phases completed while nothing was registered, which catches an adapter that
  does not register. A registered setup command or check must not answer for the agent: they no longer count there, and a verify phase that
  called no agent is no longer counted as one that must have registered.
- `runSavedResultCheck`, its Node wrapper process, `exceeded` and the directory `saved-result-checks/` are deleted.

## 3. What stays

- The bytes of an ordinary check's evidence when its output is under the limit, with two exceptions: a check that could not start says
  `error=…` where it said `exit=ENOENT`, and a saved result's check that was killed says `signal=…` where its wrapper made it `exit=1`. Orca reads
  `required check failed: <cmd>` and the last segment (`ladderSkip.ts`), and only `exit=126|127` in it.
- The phase name `verify-check`: `settleSavedResult.ts` accepts only `verify` and `verify-check` for a recovery run.
- `process.json` / `outcome.json` as the pair the reaping reads; it walks the run directory, so an old run's `saved-result-checks/` is still reaped.
- No replay after a saved result's durable entry.

## 4. What changes for a person

- A check that prints a lot passes if it passes.
- Stopping a run, or its time running out, ends its tests at once, with SIGKILL. A test runner gets no SIGTERM first, so its own teardown
  (containers, temporary databases) does not run. Setup already works this way.
- What a check leaves in the background is killed when the check ends. A project whose first check starts a server for the second must start it
  in the check that uses it. Setup already works this way.
- An interactive check that reads stdin gets end-of-file instead of waiting until the phase times out.
- Each check costs one `ps` call and a few small files.

## 5. Failure states

| State | What happens |
|---|---|
| Controller dies before the gate opens | The pipe closes; the shell exits 125; the command never ran |
| Controller dies while a check runs | The group kills itself (R3). `process.json` without `outcome.json` stays; resume finds the group gone |
| Handoff latched while checks run | The checks go on; the run stops after verify, or at the deadline as an interrupted verify |
| The saved-result fence is lost at registration | As today: the run ends `failed`, `saved-result-source-stale`, with usage 0, since no agent was called |
| Any other refusal of a check's registration | The run ends `failed`, as for an agent's phase, with usage 0 |
| A process leaves the group (`setsid`) and holds the output | Cut after 2 s, and marked. It is not killed, as today for setup; it is out of reach by design |
| `ps` cannot identify the process in five tries | The check is `error=…`, red, as a command that could not start |

## 6. Acceptance

1. A check that prints 11 MiB and exits 0 passes, and the evidence keeps both ends. Mutation: bring the limit back as a failure.
2. A check aborted by the phase's time limit leaves no process of its group. Mutation: signal the shell only.
3. An ordinary check's group is registered with the worker's hook before the command runs. Mutation: open the gate first.
4. A handoff requested while the first of two checks runs: the second check runs, `verify.json` is written, usage is known, and the run stops
   after verify. Mutation: refuse the registration.
5. A group whose controller is killed is gone, also when its shell had already ended and only a background child was left. Mutation: no
   watcher.
6. A run whose agent registered nothing has no stop proof although its check did register; a verification-only recovery has one. Mutations: count
   the check; count the phase.
7. A red run whose output lost a part is judged as unread. Mutation: ignore `incomplete`.
8. The existing suites pass, changed only where they name the deleted function or directory (`verifySavedResult`,
   `savedResultRecovery.native`, `ompVerificationOnlyRecovery`), or count registrations (`phasesCompleted`: 3 agent phases, and one check).
9. Orca's paired tests pass on the new build.

## 7. Not done

Orca's own check runner stays. It already kills the group and has no limit; it does not register its group, but Orca's checks are not part of a
run whose stop has to be proved.

A process group number that was reused by an unrelated process makes the stop proof answer "unknown", as today. Registering checks makes that a
little more likely. It is not changed here.

## 8. What the review changed

An independent reviewer traced the first draft through the code (10 findings). Taken: a latched handoff must not refuse a check (the draft would
have thrown away finished checks and left the run's usage unknown); a leaderless group blocks every resume (now R3); a lost fence ends
`failed`, not at the handoff boundary; no registration after an abort, and waiting for the check in flight; the stop proof's guard; `incomplete`;
SIGTERM and the evidence tokens named; the two test files the draft missed. Dropped from the draft: removing a stale `outcome.json`, because no path
runs the same attempt twice.
