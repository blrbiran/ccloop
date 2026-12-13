# ccloop control protocol v1

`ccloop control` is a local JSON-over-stdio boundary for an external controller. Version 1 supports the `codex` adapter with durable execution acceptance, ordered phase-end usage observation, named handoff, verifiable process-tree isolation, evidence reads, and first-attempt materialization from a committed continuation bundle. Codex budget enforcement remains explicitly `soft`; this protocol does not claim strict token caps.

## Invocation and framing

```text
ccloop control capabilities|accept|inspect|handoff|collect|read-evidence \
  --agents /absolute/private/agents.json
```

Consolidation step 4 (2026-10-01) removed --adapter/--adapter-config; `control` had already refused them since agent selection (2026-09-26), and `--agents <table>` is its only form. The agents table must be an absolute, canonical regular file, not a symlink. Stdin contains exactly one JSON value. The selected method determines the strict stdin payload, so stdin does not repeat the method name. A successful response is exactly one compact JSON value followed by one newline. Diagnostics are never written to stdout.

Exit codes are:

- `0`: the response passed its method response schema;
- `2`: a named protocol refusal such as `control-protocol-unsupported`, `control-request-invalid`, or `control-method-unavailable`;
- `1`: malformed CLI/JSON, IO failure, handler failure, or invalid handler response.

## Requests

- `capabilities`: `{}`.
- `accept` and `inspect`: a `StartEnvelopeV1`.
- `handoff`: `{ "input": StartEnvelopeV1, "request": HandoffRequestV1 }`.
- `collect`: `{ "input": StartEnvelopeV1, "afterSeq": <safe nonnegative integer> }`.
- `read-evidence`: `{ "input": StartEnvelopeV1, "ref": ArtifactRef }`.

Every object is strict: unknown fields are refused. IDs match `[A-Za-z0-9][A-Za-z0-9_.-]*`, hashes are lowercase SHA-256 hex, counters are safe integers, and timestamps require an offset. `sourceDir` is an existing canonical absolute directory with no symlink spelling. A continuation bundle must be an existing canonical directory strictly below `sourceDir/input/`.

A loop work may carry `skillPluginDir` (Orca syncskill integration, 2026-10-03), an absolute path to a directory outside any git tree that claude loads as a plugin: the claude adapter adds `--plugin-dir <dir>` and drops `--disable-slash-commands` from the installation command for plan, execute and verify. Only `accept` (and the worker, which re-parses its sealed envelope as an accept) requires it to be an existing canonical directory; `inspect`, `handoff`, `collect` and `read-evidence` check only that it is absolute, because the directory goes away with the workspace after landing. `accept` refuses the field for any agent that is not claude with the named refusal `skills-unsupported-agent` (exit `2`), before anything is persisted. An envelope without the field is unchanged in every way, including its canonical hash.

*Addendum, 2026-10-13 (session 808feb6a; the paragraph above is left as published):* the sentence "refuses the field for any agent that is not claude" now has two siblings. Since H6 (2026-10-05) a loop work may instead carry `codexSkillsDir` (codex only), and since the OMP skill injection (2026-10-13) `ompSkillsDir` (omp only): the canonical absolute per-run snapshot `skills` directory, checked the same way. At most one of the three fields may be present; `accept` refuses each one for any other kind with `skills-unsupported-agent` (exit `2`) before anything is persisted. For omp, ccloop keeps OMP's own skill discovery off and lists each snapshot skill (name, one-line description, absolute `SKILL.md` path) in every phase's system prompt; an invalid snapshot fails the phase before OMP starts, as `omp-skills-source-invalid:<detail>`.

`StartEnvelopeV1` contains protocol `1`, the complete claim and grant, a contract hash, an optional input checkpoint, and the work contract/target/base/source directory. `HandoffRequestV1` binds request ID, run ID, generation, reason, and deadline. The canonical TypeScript definitions and producer-side schemas live in `src/control/protocol.ts`.

## Responses

- `capabilities`: the protocol/capability record. Codex declares `usageObservation:"phase-end"` and `budgetEnforcement:"soft"`.
- `accept` and `inspect`: `absent`, `accepted`, `unknown`, or `stopped` execution status. `accepted` includes the durable execution ID and sealed config hash; `stopped` includes the matching generation and an evidence-backed `isolated:true` proof.
- `handoff`: `latched` or `complete` acknowledgement bound to the request ID. An acknowledgement means the immutable request was persisted; only `complete` names a produced candidate checkpoint.
- `collect`: ordered usage events after the caller's sequence watermark plus the current candidate and terminal state. A terminal state is withheld until its candidate is durable, so a controller cannot mistake an incomplete publication boundary for an archival source.
- `read-evidence`: `{artifactId,hash,base64}`; raw bytes never share stdout with JSON framing.

All six methods above are operational. The controller must still treat them as separate facts: accepted is not terminal, a handoff acknowledgement is not a quiet proof, a candidate is not an Orca-committed checkpoint, and a terminal state without complete usage observations cannot release budget. Protocol v1 never authorizes an ambient fallback to legacy `run` or `resume`.

## Execution, usage, and handoff guarantees

`accept` seals the canonical validated adapter configuration and the complete envelope before launching a detached worker. Replaying the same `runId`/generation/command identity and envelope returns the same execution; changing any envelope byte produces `control-envelope-conflict`. If launch state cannot be proven, inspection returns `unknown` and no replacement worker is guessed into existence.

The worker registers each detached Codex process group before sending its prompt. Usage events have a run-global increasing `eventSeq` and per-bucket cumulative high-water values. Missing token usage is represented by `cumulative:null`, never synthetic zero; explicit zero remains a real amount. Codex thread totals are treated as cumulative observations rather than deltas.

A named handoff binds request ID, run ID, generation, reason, and deadline. Identical replay is idempotent; changed payloads, stale generation, or envelope drift are refused. Once latched, no new phase begins. At the boundary or deadline the worker finalizes work usage, builds mechanical packet/evidence, writes candidate and explicit handoff usage (including zero), seals itself, and releases the owner lease.

`stopProof` exists only after the worker is sealed, the owner lease is released, every registered process group is quiet, a grace interval passes, and a second complete probe is quiet. PID-leader disappearance, unreadable process state, or incomplete evidence yields `null`. The proof's raw evidence and public response both carry `isolated:true`.

## Continuation and result repository

For a terminal execution, ccloop materializes `{sourceDir}/repo` as the exact archival source expected by Orca. If the attempt worktree is retained, tracked, staged, unstaged, untracked, mode, symlink, and index bytes are copied from that live workspace. Otherwise ccloop clones the published attempt ref. A pre-existing destination is accepted only when it is a real Git repository; an empty or forged directory fails closed.

When `inputCheckpoint` is present, the first attempt is constructed from the verified immutable bundle below `{sourceDir}/input/`, not from the target repository's current HEAD and not through legacy `resumeLoop`. ccloop verifies the manifest, checkpoint/predecessor binding, nested artifact hashes, Git objects, worktree bytes, modes, symlinks, and index stages before constructing the adapter. It also writes structured continuation input for `unfinished`, `pendingDecisions`, and `awaitingHuman`. The continuation always has a new run ID; predecessor state and usage remain immutable.

**Correction (2026-11-19, change-sized runs P1; Orca spec `2026-11-19-change-sized-runs-design.md` §5.2, §5.5, §6.1; Orca #363 #366).** The two paragraphs above are unchanged and still hold for every envelope without `work.attemptDelivery`. When a protocol-4 loop envelope carries `work.attemptDelivery: "ref-v1"` (refused on protocol 3 and beside `mode`), there is no `{sourceDir}/repo` and no `{sourceDir}/repos/<key>`: ccloop materializes neither. The archival source is the recorded attempt commit instead. A published attempt is its existing `refs/ccloop/<runId>/attempts/<n>`; a kept live worktree is committed on its HEAD with a temporary index (its own index and HEAD untouched), both attempt refs are set to that commit, and the worktree is removed. collect reports it in the top-level `attempt` (`AttemptRecordV1`). A continuation may also present an Orca snapshot v2 (`version: 2`: the attempt pinned at `refs/orca/runs/<predecessor>` and a range bundle `<base>..<ref>`), which ccloop fetches into `repoPath` (it must hold the base) and adds as one worktree at the attempt. Saved-result recovery reads the same snapshot as `legacy-published-candidate-v2`, verified against the recovery run's `repoPath` (for source-only eligibility, the source's `targetRepo`) without writing to it. `features` answers `attemptRef: "v1"`.

**Correction (2026-11-19, change-sized runs P1 review; Orca session `3ba26002`).** The paragraph above is unchanged; this adds what it left implicit. In `AttemptRecordV1`, `base` is `attempt^`, the attempt commit's parent -- for a live capture the worktree's HEAD at capture, for a published attempt the commit it was published on -- and not the run's start base (`work.base`); `head` is the worktree's HEAD at capture for a live capture and the attempt itself for a published one. When the agent committed inside its worktree, `attempt^` (and a live capture's `head`) is the agent's commit. A continuation reads such a snapshot v2 (`head` must be the attempt or `attempt^`). Saved-result recovery keeps v1's strict rule for `legacy-published-candidate-v2`: `attempt^` must be the source envelope's `work.base` (else `saved-result-attempt-not-on-base`) and `head` the attempt or that base (else `saved-result-snapshot-head-mismatch`); more than 10,000 files, more than 10,000 index and tree entries, or a blob over a package file's size limit is `saved-result-snapshot-too-large`, refused before any blob is read. Under the key `settle-lost-worker` does not run the legacy publishing cleanup over the attempt trees: a tree the record leaves in place stays as it is, so both attempt refs keep the recorded sha.

**Correction (2026-11-20, memory in runs; Orca spec `2026-11-20-memory-in-runs-and-read-api-design.md` §3 and its Correction (2026-11-21)).** The text above is unchanged. Both work schemas (protocol 3 and protocol 4) now accept an optional `work.memory`: `{format: "ccloop-memory-v1", sha256, tokens, ids, text}`, where `sha256` is 64 lowercase hex characters that ccloop recomputes over `text` (a mismatch, or a `text` over 8192 UTF-8 bytes, is `control-request-invalid`), `tokens` is a positive integer, `ids` holds 1–64 positive integers in the text's row order, and `text` is a non-empty string. It is refused beside `mode` exactly as `operatorNote` is. Only plan and execute prompts receive it, encoded as a JSON string; verify never does. Absent means absent: no `memory: null`, and the envelope bytes are unchanged. collect answers one top-level optional `memory: {sha256, ids, tokens}` (never the text), present iff the envelope carried the key. `features` answers `memory: "v1"`.

## Private layout and durability

The protocol owns `sourceDir/control/`. Newly created control directories use mode `0700`; newly replaced files use `0600`. Reads open leaves with `O_NOFOLLOW`. All operations reject symlink ancestors and paths escaping the canonical source directory, and they never chmod existing user paths.

Durable replacement is: create an exclusive temporary file in the destination directory, write, fsync the file, rename over the destination, then fsync the directory. Accepted/config/envelope records are durable before spawn; handoff requests are durable before acknowledgement; usage, evidence, candidate, and worker seal are independently durable. A successful response is formatted only after the method handler returns a schema-valid value.

The protocol deliberately stops at ccloop's producer boundary. Orca independently archives and re-reads evidence, captures its snapshot, commits the authoritative checkpoint, publishes D3 projections, and only then may authorize cleanup or a new continuation run. ccloop never deletes `sourceDir` or claims that its candidate alone is recoverable authority.

## Current CLI and protocol extensions

`control` is a local JSON-over-stdio boundary for an external controller such as Orca. The original v1 description above records the initial methods. See the
[current schemas](../src/control/protocol.ts) for protocol 3 and 4 run envelopes.

```bash
echo '{}' | node dist/cli.js control features
echo '{"agent":{"agent":"codex","model":"<model>"}}' \
  | node dist/cli.js control capabilities --agents /abs/private/agents.json
```

- The method is an argument: `control <method> --agents <table>`. `features` is the one method that takes no table
  (`control features`), because it must answer even when the table is broken.
- Stdin holds exactly one JSON value (the method's strict payload; the method name is not repeated). A successful
  response is one compact JSON value and a newline; diagnostics go to stderr only.
- Exit codes: `0` the response passed its method's response schema; `2` a named protocol or agent refusal (for example
  `control-request-invalid`, `control-method-unavailable`, `agent-version-drift`); `1` malformed CLI/JSON, IO failure,
  handler failure or an invalid handler response.

### Methods

| Method | Payload | Answers |
|---|---|---|
| `features` | `{}` | `{"protocol":1,"tokenPolicy":"optional-v1","savedResultRecovery":"v1","agentInstallationUpdate":"v1","transcripts":"v1","attemptRef":"v1","memory":"v1"}` |
| `capabilities` | `{"agent": <selection or null>}` | the protocol and capability record, including the selection and `configHash` |
| `models` | `{"installation": <id>, "refresh": <bool>}` | that installation's model catalog |
| `agent-installation-observe` / `-preview` / `-apply` | observation, preview, or apply request | what the installation is, a proposed change, and a receipt |
| `accept` | a start envelope | `absent`, `accepted` (execution id and sealed config hash), `unknown`, or `stopped` (with evidence) |
| `inspect` | a start envelope | the same execution status |
| `handoff` | `{"input": <envelope>, "request": <handoff request>}` | `latched` or `complete` |
| `collect` | `{"input": <envelope>, "afterSeq": <n>}` | new usage events, candidate, terminal state, progress, and the optional fields in [additional collect fields](#additional-collect-fields) |
| `read-evidence` | `{"input": <envelope>, "ref": <artifact ref>}` | the referenced bytes, base64 |
| `task-results` / `read-task-result-evidence` | an envelope (and a ref) | the task result read model and its evidence |
| `saved-result-*` | see [the schemas](../src/control/protocol.ts) | source eligibility, settlement, evidence |

### Start envelope fields

Besides the contract, target, base and source directory:

- `priorFailures` — up to three earlier failures, oldest first, for this run's plan and execute.
- `operatorNote` — the person's note for **plan and execute only** (verify never gets it). `text` is 1–4096 UTF-8
  bytes; `scope` is `next-attempt` or `remaining-attempts`. `remaining-attempts` reaches every attempt. `next-attempt`
  reaches the first attempt this run plans or executes; a continuation that resumes at verify passes it on to the next
  attempt, because the resumed attempt's plan and execute do not run again.
- `additionalRepos` — one `{key, targetRepo, base}` per extra repository, in contract order. When present, its keys are
  exactly the contract's `additionalRepos` keys.
- `skillPluginDir` (claude), `codexSkillsDir` (codex) or `ompSkillsDir` (omp) — at most one; an invalid snapshot or a
  kind mismatch is refused before anything is persisted.

A saved-result recovery (`mode: "verify-saved-result"`) builds no prompt, so it takes neither `priorFailures` nor an
operator note.

### Additional `collect` fields

Top-level fields, each absent when it does not apply, so a caller that predates them sees no new bytes:

- `decisions` and `debug` — what the collected candidate's attempt reported, carried opaquely.
- `flow` — Orca's flow-step report, read the same way.
- `failureCause` — why the run failed or was exhausted, present iff there is a terminal state that carries one.
- `toolRules` — the run's tool-rule report, present iff the contract has rules and `run/tool-rules.json` exists.
- `transcripts` — one entry per agent call ([live transcripts](#live-transcripts)).
- `dirs` — one entry per extra repository, in contract order: `{key, resultRepo, changedPaths, attemptSha}`.
  `changedPaths` is ccloop's own observation of the current attempt (`[]` before there is one); `attemptSha` is null
  before the attempt is published, and after a crash resume (which writes no `commits.json`).

### Live transcripts

Each adapter call writes `transcript.jsonl` in its own evidence directory, capped at 128 MiB per call (an oversized or
unterminated line is replaced by a marker line). `collect` lists calls as `{attempt, phase, seq, path, bytes, final,
truncatedAt}`: `path` is relative to `<sourceDir>/run`, `seq` is the call's 1-based order within its phase, `truncatedAt`
names the byte at which recording stopped, and `final` means the call wrote `outcome.json`, the run is terminal, or a
stop proof exists — so a call whose worker died does not read as live forever. Listing never follows a symlink and never
leaves the run directory. ccloop does not copy the bytes: the caller reads the file itself.
