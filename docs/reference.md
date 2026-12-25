# Contract and adapter reference

[Back to the quickstart](../README.md)

## Writing a contract

The schema is [`src/contract/schema.ts`](../src/contract/schema.ts) (zod, `.strict()` — **one extra field rejects the whole file**). A complete
example is [`first-run-contract.json`](../examples/v1/first-run-contract.json). Six required blocks:

```jsonc
{
  "objective": {
    "taskId": "example-1",
    "goal": "…",                  // what must be achieved
    "successCondition": "…",      // what counts as done
    "nonGoals": ["…"]             // what must not be done
  },
  "context": {
    "repoPath": ".",              // the worktree is opened from this repository
    "targetPaths": ["src"],       // at least one
    "relevantDocs": [],
    "buildTestCommands": ["npm test"],   // at least one
    "constraints": ["smallest possible diff"]
  },
  "executionPolicy": {
    "autonomyLevel": "L2",        // V1 accepts only "L2"
    "maxAttempts": 3,
    "perAttemptTimeoutMs": 300000,
    "totalRuntimeBudgetMs": 900000,
    "tokenBudget": 200000,        // null = no token ceiling
    "worktreeRequired": true,     // V1 accepts only true
    "partialOutcomeRecoveryWindowMs": 1000   // after execute is aborted, how long it may still emit a partial result
  },
  "safetyPolicy": {
    "allowlistPaths": ["src/**"],
    "denylistPaths": [".env", "auth/**"],
    "maxFilesTouched": 10,
    "humanGateConditions": ["touches gated path"]
  },
  "verification": {
    "verifierType": "agent",      // "command" | "agent"
    "requiredChecks": ["…"],      // at least one
    "rejectOn": ["tests fail"],   // at least one; handed to the verifier. ccloop does not grep evidence for it. Under a command verifier it has no effect — write a check command instead (for example ! grep -q 'tests fail' out.log)
    "evidenceRequired": ["command output"]
  },
  "escalationAndExit": {
    "escalationTargets": ["human"],
    "pauseOn": ["missing information"],
    "stopOn": ["budget exhausted"],
    "terminalStates": [ /* must be exactly the five below */ ]
  }
}
```

**Terminal states (five, a fixed set)**:

| Terminal state | Meaning |
|---|---|
| `succeeded` | Verification passed |
| `blocked_waiting_human` | A person must decide; the loop stopped on purpose |
| `exhausted` | Budget (attempts / time / tokens) ran out |
| `cancelled` | A stop signal cancelled it |
| `failed` | It failed |

`terminalStates` must contain and **only** contain these five — too few, too many or a duplicate is a schema error. This
is not a setting: it makes V1's whole set explicit in every contract.

### Several repositories

A run may work in more than one repository (a multi-directory group). `context` then carries `repoKey` **if and only
if** it carries `additionalRepos`:

```jsonc
"context": {
  "repoPath": "/path/to/alpha",
  "repoKey": "alpha",
  "targetPaths": ["."],
  "buildTestCommands": ["true"],
  "additionalRepos": [
    { "key": "beta", "repoPath": "/path/to/beta", "targetPaths": ["."],
      "allowlistPaths": ["."], "denylistPaths": [], "requiredChecks": ["true"] }
  ]
}
```

- `repoPath` is the primary; `repoKey` names it in prompts, evidence and `collect`.
- 1 to 7 extras (8 repositories in all). Every key is unique and differs from `repoKey`, and each matches
  `^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?$`.
- `targetPaths` has at least one entry. `allowlistPaths`, `denylistPaths` and `requiredChecks` are optional per extra
  repository.
- Each extra repository gets its own worktree, its own path policy and its own attempt commit; see [the run directory](operations.md#the-run-directory).

A contract without these fields is byte-identical to before.

### Tool rules

`executionPolicy.toolRules` is optional and strict at every level:

```jsonc
"toolRules": {
  "commands": [{ "kind": "prefix", "value": "npm test" }],
  "network": false,
  "secretEnv": ["DEPLOY_TOKEN"]
}
```

`commands` (at most 64) closes the set of shell commands an adapter may run; `kind` is `exact` or `prefix`. A value
containing a shell separator (`&`, `|`, `;`, a newline or a carriage return) is refused, because a compound command
cannot be one rule. `network` is a boolean; `secretEnv` names at most 32 environment variables. The mapping to each
agent is never wider than the rule, and a rule a kind cannot enforce is reported as `detected`, `recorded-only` or
`refused` rather than silently accepted. When the contract has rules and the run wrote `run/tool-rules.json`, `collect`
returns it as `toolRules`.

### Intermittent required checks

`verification.intermittentChecks` is optional; its one value is `"rerun-v1"`. Absent, a red required check is run once
and handled exactly as before. With it, a primary-repository required check whose first run is red is re-run whole and
unchanged, at most twice, stopping at the first exit 0. Every run has the same bound, the verify phase's own timeout:
ccloop has no per-check timeout, so a re-run the phase deadline cuts ends the phase as a hanging check does. The check
passes only when a re-run exits 0 **and** no failing test any run named is in a file the change touched **and** the change
touched no test support (fixtures and helpers under a test directory, `conftest.py`, `*.setup.*`, a runner's config);
when a red run's failing tests cannot be read, it passes only if the change touched no test file at all. The change is
read from git, never from the agent's reported `changedFiles`: `git diff --name-only <run base>` plus untracked files,
where the run base is the commit the run's first attempt started from (`intermittent-check-base.json`, see [the run directory](operations.md#the-run-directory)).

Failing tests are read from node:test's TAP and spec reporters, Vitest, Jest and pytest (`src/testOutcomes/`).
A check that passes this way passes in the same attempt; a rejection keeps its category (`required-check-failed`) and
`safeToRetry`, with one evidence line naming why. Each judged check is recorded in `verify.json` as `checkOutcomes`
(command, exits, verdict, classification, failing tests, the owned ones, touched test files); ccloop writes that field
and drops one from an agent verifier's answer. Not judged: extra repositories' checks, setup commands, and saved-result
recovery, whose checks still run once each.

Every required check and setup command runs as `sh -c` with the PATH ccloop was started with; no login profile is read,
because one may reorder that PATH (macOS's `/etc/profile` puts `/usr/bin` first).

### Setup commands

`context.setupCommands` run in the attempt worktree before the first phase. They only prepare: every command runs, and one
that fails is told to the planner and the executor while the attempt goes on. The required checks decide; when one is red
after a failed setup command, its evidence also names that command (`setup command failed: ...`). Setup may write only what
Git ignores. Whatever else it changes is put back before the agent starts, also when setup is cut short; when that is not
possible (setup committed, say) the run ends `setup-failed`. The recorder behind this is a library entry,
`ccloop/setup-tree` (`recordSetupTree`, `restoreSetupTree`).

The same reader and rule are a library entry, `ccloop/test-outcomes` (`parseTestOutcomes`, `judgeObservations`,
`isTestPath`, `isTestSupportPath`, `testIdKey`); `package.json`'s `exports` also keeps `ccloop/package.json` resolvable.

## Agents and adapters

The adapter contract (`src/runtime/types.ts`) has three phases: `plan` / `execute` / `verify`. ccloop sends one JSON
request on stdin and reads one JSON result from stdout.

### The agents table and the selection file

> Consolidation step 4 (2026-10-01) removed `--adapter` / `--adapter-config`. `run` / `resume` / `sweep` with either one
> exits 1 with `unknown flag --adapter` (or `--adapter-config`) — like any other unknown flag, with no special hint.
> `--agents` is the only form today.

The agents table (`ccloop-agents-table-v1`) records which agent CLIs are installed. Detect them, keep the entries you
want in a file, then validate it:

```bash
node dist/cli.js agents detect                            # draft: {"schema":"ccloop-agents-detect-v1","table":{...},"candidates":[...]}
node dist/cli.js agents validate /abs/private/agents.json  # does each installation's --version still match the table?
```

The table must be an **absolute path that is its own realpath** (on macOS write `/private/tmp`, not `/tmp`), owned by
you, with the file and its directory not group- or world-writable. A codex installation looks like this:

```json
{ "schema": "ccloop-agents-table-v1",
  "installations": { "codex": {
    "kind": "codex", "command": ["/abs/path/to/codex"], "version": "0.155.1", "configDir": null,
    "timeoutMs": 120000, "killGraceMs": 250, "sandbox": "workspace-write", "budgetMode": "soft" } } }
```

The selection file is `{"selection": {...}, "configHash": "<64 hex>"}`. Ask ccloop for both; do not compute them:

```bash
echo '{"agent":{"agent":"codex","model":"<model>"}}' \
  | node dist/cli.js control capabilities --agents /abs/private/agents.json
# copy the answer's selection and configHash verbatim into the selection file
```

At `run`, ccloop recomputes both against the table it has: a version mismatch is `agent-version-drift`, a hash mismatch
is `control-config-hash-mismatch`, and both happen before the contract is read or the run directory touched.

### Scripted adapter for tests

`ScriptedAdapter` (`{ "frames": [ { "plan": {...}, "execution": {...}, "verification": {...} } ] }`, one frame per
attempt) still exists as a library class: tests construct it and pass it to `runLoop` / `resumeLoop`. The CLI cannot
select it. The CLI's test suite uses a [fake Codex executable](../tests/fixtures/fake-codex.mjs) to test live-run plumbing without provider calls.

### Claude Code

claude is reached only through `run --agents <table> --agent-selection <file>` (and the `resume` / `sweep --agents`
that follow) or `control`. `ClaudeAgentAdapter` (`src/runtime/claude/claudeAgentAdapter.ts`) starts one
`scripts/claude-phase-runner.mjs` child per phase: JSON request on stdin, JSON result on stdout.

The bundled runner is the reference implementation. It:

- runs `claude -p --output-format stream-json --verbose --include-partial-messages --json-schema <phase schema>
  <prompt>` in `request.worktreePath`, with a JSON Schema constraining the model's output;
- collects the files this attempt actually changed and the diff with `git status --porcelain=v1 -z
  --untracked-files=all` plus `git diff` — **it does not trust the model's own report**;
- extracts token counts from claude's `usage` (accepting both `input_tokens` and `inputTokens`) and records a missing
  field, a wrong type and a non-finite number as distinct observations instead of quietly reading 0;
- on `SIGTERM` / `SIGINT`, tries to emit a partial result with `completionStatus: "partial"` within
  `partialOutcomeRecoveryWindowMs`.

The runner is fixed: `ClaudeAgentAdapter` always starts this file. The only configurable part is the installation's
`command` — the claude CLI the runner calls.

### Codex

The codex adapter uses the installation's `sandbox` (`read-only` or `workspace-write`) and accepts only
`budgetMode: "soft"`; codex budget enforcement is soft, and ccloop does not claim a strict token cap. Each phase runs
in the installation's private homes.

- A call rejected with a 429 **before any work** is tried again after 30 s, 60 s and 120 s, within the phase's time
  limit; each call keeps its own evidence directory and a rejected one also records `rate-limit.json`.
- A provider 5xx or a network failure is retried only for a read-only phase (plan, verify) or for a call that observed
  no work. The contract's `perAttemptTimeoutMs` bounds the whole phase, not each try.
- An execute phase must answer in the strict `{ "result": … }` envelope whose `result` passes the execution union; plan
  and verify use their own phase schemas. Only an established strict execute envelope owns an opaque report subtree.
- **Single calls** bring their own JSON Schema, and the codex provider accepts strict schemas only: every object closed,
  every property in `required`, an optional property spelled `anyOf: [schema, null]`. ccloop projects the caller's
  schema on the wire and removes the nulls it added, guided by the caller's own schema; the call's schema, prompt hash
  and answer validation are unchanged. A schema strict mode cannot express (a free-form object, `oneOf`, `allOf`, `not`,
  `$ref`, `$defs`, `patternProperties`) is refused **before the spawn** with
  `codex-single-call-schema-unsupported:<path>:<reason>`.

### oh-my-pi

An OMP installation accepts one absolute executable and no preset arguments. The model name comes from **that
installation's own configuration**: `agents detect` reads the effective `modelRoles.default` and the model catalog and
writes only an exactly and uniquely resolved `provider/model`; default model names are not shared across machines. A
hand-written entry is allowed, for example:

```json
{ "schema": "ccloop-agents-table-v1", "installations": { "omp": {
  "kind": "omp", "command": ["/abs/path/to/omp"], "version": "<detected-version>",
  "configDir": "/abs/private/omp-agent", "profile": null,
  "defaultModel": "your-provider/your-model", "timeoutMs": 120000, "killGraceMs": 5000
} } }
```

`configDir` and a named `profile` are alternatives; with a profile, set `configDir` to `null`. Versions and catalogs
come from the machine's own detection. Updating an existing installation's version or path must still resolve its
**frozen exact model**, otherwise the preview marks it unselectable and Apply checks again and refuses drift.

Each plan / execute / verify is a separate OMP print call. ccloop passes the phase's system prompt, with extensions,
skills and sessions off; plan and verify may only read / grep / glob, while execute may also edit / write / bash. Even
if OMP tends to finish the whole task, it must stop after this phase's JSON answer: extra continuation, a disabled tool
or a model switch in the event stream is refused. plan and verify are refused if they move HEAD or a git-visible file;
execute is refused if it commits on its own or moves HEAD. ccloop uses Git's observed changes to apply path policy.
If the reported file list differs, ccloop records the discrepancy in `changed-files-difference.json`.

OMP usage is the sum of input, output, cacheRead and cacheWrite of every complete assistant message; an interrupted call
with only partial messages leaves usage unknown, and the lower bound is not reported as a known total. A zero-cost
field from the proxy does not mean the model was free. The first round uses a restricted CLI plus isolated acceptance:
git-ignored files and host side effects outside the worktree still need outer isolation; this is not a full sandbox.
OMP's syncskill injection goes through `ompSkillsDir`: ccloop keeps OMP's own skill discovery off and lists each
snapshot skill's name, one-line description and absolute `SKILL.md` path in every phase's system prompt, for the model
to read on demand; an invalid snapshot fails before OMP starts with `omp-skills-source-invalid:<detail>`.

OMP's **single call** (estimate / clarify / split) needs a catalog row that declares the `maxTokens` cap pi-ai sends,
and whose provider is not `openrouter` (pi-ai sends no cap there unless one is given explicitly). Such a row reports
`singleCallExecution: "v1"`; any other row reports `null`, and the call is refused as `omp-single-call-unavailable`. The
call re-reads the catalog inside its own deadline, and a row whose cap exceeds the caller's `maxOutputTokens` is refused
before the spawn (`omp-single-call-cap-exceeded`).

### Prompts

`src/runtime/claude/prompts.ts` generates the three phase prompts mechanically from the contract. Two hard rules are
worth naming:

- The executor prompt says **"Never declare final success; only report what changed in this attempt."** Deciding
  success belongs to the verifier.
- The verifier prompt injects `rejectOn` and `evidenceRequired` verbatim and requires "missing evidence means
  `approved: false`".

## Development and packaging

From a checkout with dependencies installed, use the compiled CLI or the source entry point:

```bash
node dist/cli.js <command> ...
npm run dev -- <command> ...      # tsx src/cli.ts
```

`npm link` puts a global `ccloop` on PATH (`package.json` already declares `bin`).

As an Orca dependency, Orca pins a commit through a git URL (`"ccloop": "github:blrbiran/ccloop#<commit>"`). npm
installs devDependencies and runs `prepare` (that is, `npm run build`) inside a temporary clone, then packs only what
`package.json`'s `files` lists — so besides `dist/`, the runtime-read `scripts/claude-phase-runner.mjs` and the
`scripts/claude-stream.mjs` it imports must stay in `files` (`tests/packaging/gitDependency.test.ts` guards this). Side
effect: `npm install` in this repository also builds once.

Self-check:

```bash
npm run typecheck
npm test              # builds dist and tests the files affected by your changes
npm run test:full     # runs the full suite
```

## Project material

| What you want | Where |
|---|---|
| Current progress, open items, past rulings | [Handoff](handoff/handoff.md), [its reference by topic](handoff/reference.md) and `.superpowers/sdd/**/progress.md` |
| Design and plan for each feature | [Specs](superpowers/specs/) and [plans](superpowers/plans/) |
| The control protocol | [Protocol docs](control-protocol-v1.md) and [schemas](../src/control/protocol.ts) |
| The codex adapter | [Codex adapter](codex-adapter.md) and [source](../src/runtime/codex/) |
| Background on loop engineering | [Loop engineering](ref/LoopEngineering.md) and [how to stop](ref/loop-how-to-stop.md) |
| This repository's collaboration rules | [AGENTS.md](../AGENTS.md) |
